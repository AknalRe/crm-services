import type { CallIceServer, CallMediaType, CallSignalPayload } from '../../types';
import {
  buildOptimalAudioConstraints,
  enhanceOpusSdp,
  tuneAudioSender,
} from './audioQuality';
import { WsMediaRelayClient, type WsRelayAuth } from './wsMediaFallback';

export type WebRtcConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export interface WebRtcEngineCallbacks {
  onLocalStream?: (stream: MediaStream | null) => void;
  onRemoteStream?: (stream: MediaStream | null) => void;
  onConnectionStateChange?: (state: WebRtcConnectionState) => void;
  onScreenShareChange?: (sharing: boolean) => void;
  onIceWarning?: (warning: string | null) => void;
  relayAuth?: WsRelayAuth;
  onSignalOut?: (signal: {
    kind: 'offer' | 'answer' | 'ice' | 'renegotiate';
    sdp?: string;
    candidate?: Record<string, unknown>;
    mediaType?: CallMediaType;
  }) => void | Promise<void>;
}

export function hasTurnServerConfigured(iceServers: CallIceServer[]): boolean {
  return iceServers.some((srv) => {
    const list = Array.isArray(srv.urls) ? srv.urls : [srv.urls];
    return list.some((u) => /^turns?:/i.test(String(u || '').trim()));
  });
}

export function shouldMirrorLocalPreview(
  stream: MediaStream | null,
  isScreenSharing = false
): boolean {
  if (!stream || isScreenSharing) return false;
  const track = stream.getVideoTracks()[0];
  if (!track) return false;
  const facing = track.getSettings?.().facingMode;
  if (facing === 'environment') return false;
  const label = String(track.label || '').toLowerCase();
  if (/\b(back|rear|environment|belakang)\b/.test(label)) return false;
  return true;
}

export function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }, timeoutMs);

    const onChange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function isPortraitViewport(): boolean {
  return typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
}

export function getPreferredCameraDimensions(): Pick<
  MediaTrackConstraints,
  'width' | 'height' | 'aspectRatio'
> {
  return isPortraitViewport()
    ? {
        aspectRatio: { ideal: 3 / 4 },
        width: { ideal: 720 },
        height: { ideal: 960 },
      }
    : {
        aspectRatio: { ideal: 16 / 9 },
        width: { ideal: 1280, max: 1280 },
        height: { ideal: 720, max: 720 },
      };
}

export async function ensurePortraitTrackIfNeeded(
  track: MediaStreamTrack | undefined | null
): Promise<void> {
  if (!track || !isPortraitViewport() || typeof track.applyConstraints !== 'function') return;
  try {
    const settings = track.getSettings?.() || {};
    if (settings.width && settings.height && settings.width > settings.height) {
      try {
        await track.applyConstraints({
          aspectRatio: { ideal: 3 / 4 },
          width: { ideal: 720 },
          height: { ideal: 960 },
        });
      } catch {
        // Fallback simpler aspectRatio constraint
      }
      const after = track.getSettings?.() || {};
      if (after.width && after.height && after.width > after.height) {
        try {
          await track.applyConstraints({ aspectRatio: 3 / 4 });
        } catch {
          // Device driver locked native orientation
        }
      }
    }
  } catch {
    // Ignore constraint probe failures
  }
}

export class WebRtcCallEngine {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private remoteStream: MediaStream = new MediaStream();
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private prePcSignals: CallSignalPayload[] = [];
  private wsRelay: WsMediaRelayClient | null = null;
  private relayActive = false;
  private relayFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private facingMode: 'user' | 'environment' = 'user';
  private isMuted = false;
  private isVideoOn = false;
  private isScreenSharing = false;
  private trickleEnabled = true;
  private polite = true;
  private makingOffer = false;
  private signalQueue: Promise<void> = Promise.resolve();
  private iceRestartCount = 0;
  private iceStallTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(
    private iceServers: CallIceServer[],
    private callbacks: WebRtcEngineCallbacks
  ) {}

  public updateIceServers(iceServers: CallIceServer[]) {
    if (!Array.isArray(iceServers) || iceServers.length === 0) return;
    this.iceServers = iceServers;
    try {
      this.pc?.setConfiguration({ iceServers });
    } catch {
      // Ignore configuration errors on closing peer connections
    }
  }

  private enqueueSignal<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.signalQueue.then(fn, fn);
    this.signalQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private clearIceTimers() {
    if (this.iceStallTimer) {
      clearTimeout(this.iceStallTimer);
      this.iceStallTimer = null;
    }
    if (this.disconnectRecoveryTimer) {
      clearTimeout(this.disconnectRecoveryTimer);
      this.disconnectRecoveryTimer = null;
    }
    if (this.relayFallbackTimer) {
      clearTimeout(this.relayFallbackTimer);
      this.relayFallbackTimer = null;
    }
  }

  private activateWsRelayFallback() {
    if (this.destroyed || this.wsRelay || !this.callbacks.relayAuth || !this.trickleEnabled) return;
    if (this.pc?.connectionState === 'connected') return;

    const relay = new WsMediaRelayClient(this.callbacks.relayAuth, {
      onRelayConnected: (peers) => {
        if (this.destroyed) return;
        if (peers.length > 0) {
          this.relayActive = true;
          this.callbacks.onIceWarning?.(null);
          this.callbacks.onConnectionStateChange?.('connected');
        }
      },
      onPeerMediaActive: () => {
        if (this.destroyed || this.relayActive) return;
        this.relayActive = true;
        this.callbacks.onIceWarning?.(null);
        this.callbacks.onConnectionStateChange?.('connected');
      },
      onPeerStreamChange: (_pid, stream) => {
        if (this.destroyed) return;
        if (this.pc?.connectionState !== 'connected') {
          this.callbacks.onRemoteStream?.(stream);
        }
      },
      onClosed: () => {
        this.wsRelay = null;
        this.relayActive = false;
      },
    });
    this.wsRelay = relay;
    relay.start(this.isScreenSharing ? this.screenStream || this.localStream : this.localStream, this.isScreenSharing);
  }

  private stopWsRelayIfNativeConnected() {
    if (this.wsRelay) {
      this.wsRelay.destroy();
      this.wsRelay = null;
    }
    this.relayActive = false;
  }

  private notifyLocalStreamUpdated(stream: MediaStream | null) {
    this.callbacks.onLocalStream?.(stream);
    if (this.wsRelay) {
      this.wsRelay.updateLocalStream(
        this.isScreenSharing ? this.screenStream || this.localStream : this.localStream,
        this.isScreenSharing
      );
    }
  }

  private async setLocalSdpWithOpus(
    pc: RTCPeerConnection,
    desc: RTCSessionDescriptionInit
  ): Promise<string | undefined> {
    if (desc.sdp) {
      const enhancedSdp = enhanceOpusSdp(desc.sdp, 64_000);
      try {
        await pc.setLocalDescription({ type: desc.type, sdp: enhancedSdp });
        return enhancedSdp;
      } catch {
        // Fallback to unmodified SDP if browser rejects Opus fmtp modification
      }
    }
    await pc.setLocalDescription(desc);
    return desc.sdp;
  }

  private findVideoTransceiver(): RTCRtpTransceiver | null {
    if (!this.pc) return null;
    return (
      this.pc
        .getTransceivers()
        .find(
          (t) =>
            t.sender.track?.kind === 'video' ||
            t.receiver.track?.kind === 'video' ||
            t.mid === 'video'
        ) || null
    );
  }

  private async applyVideoSenderLimits(sender: RTCRtpSender | null, maxBitrate = 950_000): Promise<void> {
    if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      return;
    }
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = maxBitrate;
      await sender.setParameters(params);
    } catch {
      // Some browsers restrict setParameters before negotiation completes
    }
  }

  private sendRenegotiateOffer(iceRestart = false): Promise<void> {
    return this.enqueueSignal(async () => {
      if (!this.pc || !this.trickleEnabled) return;
      if (this.pc.signalingState !== 'stable') return;
      this.makingOffer = true;
      try {
        if (iceRestart && typeof this.pc.restartIce === 'function') {
          this.pc.restartIce();
        }
        const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        if (this.pc.signalingState !== 'stable') return;
        const sdpOut = await this.setLocalSdpWithOpus(this.pc, offer);
        await this.callbacks.onSignalOut?.({
          kind: 'renegotiate',
          sdp: sdpOut,
          mediaType: 'VIDEO',
        });
      } finally {
        this.makingOffer = false;
      }
    });
  }

  private triggerIceRestartIfAllowed() {
    if (!this.pc || !this.trickleEnabled) return;
    if (this.iceRestartCount >= 2) {
      if (!hasTurnServerConfigured(this.iceServers)) {
        this.callbacks.onIceWarning?.(
          'Koneksi video langsung terhambat jaringan seluler/firewall. Tambahkan server TURN di Pengaturan → Panggilan.'
        );
      }
      return;
    }
    this.iceRestartCount += 1;
    void this.sendRenegotiateOffer(true).catch(() => {});
  }

  private createPeerConnection(trickle: boolean): RTCPeerConnection {
    this.trickleEnabled = trickle;
    this.clearIceTimers();
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers.length > 0
        ? (this.iceServers as RTCIceServer[])
        : [{ urls: 'stun:stun.l.google.com:19302' }],
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle',
    });

    this.remoteStream = new MediaStream();

    const emitRemoteSnapshot = () => {
      const liveTracks = this.remoteStream
        .getTracks()
        .filter((t) => t.readyState !== 'ended');
      this.callbacks.onRemoteStream?.(new MediaStream(liveTracks));
    };

    pc.ontrack = (ev) => {
      if (ev.track) {
        const exists = this.remoteStream.getTracks().some((t) => t.id === ev.track.id);
        if (!exists) {
          this.remoteStream.addTrack(ev.track);
        }
        ev.track.onunmute = () => emitRemoteSnapshot();
        ev.track.onmute = () => emitRemoteSnapshot();
        ev.track.onended = () => {
          this.remoteStream.removeTrack(ev.track);
          emitRemoteSnapshot();
        };
      }
      if (ev.streams && ev.streams[0]) {
        for (const t of ev.streams[0].getTracks()) {
          if (!this.remoteStream.getTracks().some((existing) => existing.id === t.id)) {
            this.remoteStream.addTrack(t);
          }
        }
      }
      emitRemoteSnapshot();
    };

    pc.onicecandidate = (ev) => {
      if (this.trickleEnabled && ev.candidate) {
        void this.callbacks.onSignalOut?.({
          kind: 'ice',
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        this.clearIceTimers();
        this.iceRestartCount = 0;
        this.stopWsRelayIfNativeConnected();
        this.callbacks.onIceWarning?.(null);
      } else if (iceState === 'checking' && this.trickleEnabled && !this.iceStallTimer) {
        if (!this.relayFallbackTimer && this.callbacks.relayAuth) {
          this.relayFallbackTimer = setTimeout(() => {
            this.relayFallbackTimer = null;
            if (this.pc && this.pc.connectionState !== 'connected') {
              this.activateWsRelayFallback();
            }
          }, 5500);
        }
        this.iceStallTimer = setTimeout(() => {
          this.iceStallTimer = null;
          if (!this.pc) return;
          if (this.pc.iceConnectionState === 'checking' || this.pc.iceConnectionState === 'disconnected') {
            if (!hasTurnServerConfigured(this.iceServers) && !this.relayActive) {
              this.callbacks.onIceWarning?.(
                'Koneksi langsung terhambat NAT/firewall. Mengalihkan ke relay server...'
              );
            }
            if (!this.polite) {
              this.triggerIceRestartIfAllowed();
            }
          }
        }, 7000);
      } else if (iceState === 'disconnected' && this.trickleEnabled && !this.disconnectRecoveryTimer) {
        this.disconnectRecoveryTimer = setTimeout(() => {
          this.disconnectRecoveryTimer = null;
          if (this.pc && this.pc.iceConnectionState === 'disconnected' && !this.polite) {
            this.triggerIceRestartIfAllowed();
          }
        }, 2500);
      } else if (iceState === 'failed' && this.trickleEnabled) {
        this.activateWsRelayFallback();
        if (!this.polite) {
          this.triggerIceRestartIfAllowed();
        }
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected') {
        this.clearIceTimers();
        this.stopWsRelayIfNativeConnected();
        this.callbacks.onIceWarning?.(null);
        this.callbacks.onConnectionStateChange?.('connected');
      } else if (st === 'connecting') {
        if (!this.relayActive) {
          this.callbacks.onConnectionStateChange?.('connecting');
        }
        if (this.trickleEnabled && !this.relayFallbackTimer && this.callbacks.relayAuth) {
          this.relayFallbackTimer = setTimeout(() => {
            this.relayFallbackTimer = null;
            if (this.pc && this.pc.connectionState !== 'connected') {
              this.activateWsRelayFallback();
            }
          }, 6000);
        }
      } else if (st === 'disconnected') {
        if (!this.relayActive) this.callbacks.onConnectionStateChange?.('reconnecting');
      } else if (st === 'failed') {
        this.activateWsRelayFallback();
        if (!this.relayActive) this.callbacks.onConnectionStateChange?.('failed');
      } else if (st === 'closed') {
        if (!this.relayActive) this.callbacks.onConnectionStateChange?.('disconnected');
      }
    };

    this.pc = pc;
    return pc;
  }

  public async acquireLocalMedia(opts: { video: boolean; audioDeviceId?: string }): Promise<MediaStream> {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Browser tidak mendukung akses mikrofon/kamera. Pastikan halaman dibuka melalui HTTPS.'
      );
    }

    const dims = getPreferredCameraDimensions();
    const constraints: MediaStreamConstraints = {
      audio: buildOptimalAudioConstraints(opts.audioDeviceId),
      video: opts.video
        ? {
            facingMode: this.facingMode,
            ...dims,
          }
        : false,
    };

    let acquired: MediaStream;
    try {
      acquired = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err: any) {
      // Fallback to audio-only if camera failed on a video call
      if (opts.video && !this.destroyed) {
        acquired = await navigator.mediaDevices.getUserMedia({
          audio: constraints.audio,
          video: false,
        });
        this.isVideoOn = false;
      } else {
        throw new Error(
          err?.name === 'NotAllowedError'
            ? 'Izin mikrofon atau kamera ditolak browser. Aktifkan izin di bilah alamat lalu coba lagi.'
            : 'Gagal mengakses mikrofon atau kamera perangkat Anda.'
        );
      }
    }

    if (this.destroyed) {
      acquired.getTracks().forEach((t) => t.stop());
      throw new Error('Panggilan telah dihentikan.');
    }
    this.localStream = acquired;
    for (const audioTrack of this.localStream.getAudioTracks()) {
      try {
        if ('contentHint' in audioTrack) audioTrack.contentHint = 'speech';
      } catch {
        // ignore unsupported contentHint
      }
    }

    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
      await ensurePortraitTrackIfNeeded(videoTrack);
      if (this.destroyed) {
        this.localStream.getTracks().forEach((t) => t.stop());
        this.localStream = null;
        throw new Error('Panggilan telah dihentikan.');
      }
    }

    this.isVideoOn = this.localStream.getVideoTracks().length > 0;
    this.isMuted = false;
    this.callbacks.onLocalStream?.(this.localStream);
    return this.localStream;
  }

  private attachLocalTracks(pc: RTCPeerConnection) {
    if (!this.localStream) return;
    for (const track of this.localStream.getTracks()) {
      const sender = pc.addTrack(track, this.localStream);
      if (track.kind === 'audio') {
        void tuneAudioSender(sender, 96_000);
      }
    }
  }

  // Meta Cloud API: Create complete non-trickle SDP Offer (voice-only)
  public async createMetaOutboundOffer(): Promise<string> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: false });
    const pc = this.createPeerConnection(false);
    this.attachLocalTracks(pc);
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
    const sdpOut = await this.setLocalSdpWithOpus(pc, offer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription?.sdp || sdpOut || offer.sdp || '';
  }

  // Meta Cloud API: Accept incoming remote SDP Offer and return complete non-trickle SDP Answer
  public async acceptMetaInboundOffer(remoteSdpOffer: string): Promise<string> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: false });
    const pc = this.createPeerConnection(false);
    this.attachLocalTracks(pc);
    await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdpOffer });
    const answer = await pc.createAnswer();
    const sdpOut = await this.setLocalSdpWithOpus(pc, answer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription?.sdp || sdpOut || answer.sdp || '';
  }

  // WebRTC Room: Prepare peer connection as initiator (creates offer and sends via signaling callback)
  public async startRoomAsInitiator(mediaType: CallMediaType): Promise<void> {
    this.polite = false;
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: mediaType === 'VIDEO' });
    const pc = this.createPeerConnection(true);
    this.attachLocalTracks(pc);
    const videoSender = this.findVideoTransceiver()?.sender || null;
    void this.applyVideoSenderLimits(videoSender, 900_000);
    await this.enqueueSignal(async () => {
      this.makingOffer = true;
      try {
        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true,
        });
        const sdpOut = await this.setLocalSdpWithOpus(pc, offer);
        await this.callbacks.onSignalOut?.({
          kind: 'offer',
          sdp: sdpOut,
          mediaType,
        });
      } finally {
        this.makingOffer = false;
      }
    });
    await this.flushPrePcSignals();
    if (!this.relayFallbackTimer && this.callbacks.relayAuth) {
      this.relayFallbackTimer = setTimeout(() => {
        this.relayFallbackTimer = null;
        if (this.pc && this.pc.connectionState !== 'connected') {
          this.activateWsRelayFallback();
        }
      }, 6500);
    }
  }

  // WebRTC Room: Prepare peer connection as responder (waits for offer signal from remote peer)
  public async prepareRoomAsResponder(mediaType: CallMediaType): Promise<void> {
    this.polite = true;
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: mediaType === 'VIDEO' });
    const pc = this.createPeerConnection(true);
    this.attachLocalTracks(pc);
    const videoSender = this.findVideoTransceiver()?.sender || null;
    void this.applyVideoSenderLimits(videoSender, 900_000);
    await this.flushPrePcSignals();
    if (!this.relayFallbackTimer && this.callbacks.relayAuth) {
      this.relayFallbackTimer = setTimeout(() => {
        this.relayFallbackTimer = null;
        if (this.pc && this.pc.connectionState !== 'connected') {
          this.activateWsRelayFallback();
        }
      }, 7500);
    }
  }

  private async flushPrePcSignals() {
    if (!this.pc || this.prePcSignals.length === 0) return;
    const queued = this.prePcSignals.splice(0);
    for (const sig of queued) {
      await this.handleIncomingSignal(sig);
    }
  }

  // WebRTC Room: Rebuild RTCPeerConnection keeping existing localStream/screenStream (used when remote peer refreshes)
  public async restartPeerAsInitiator(mediaType: CallMediaType): Promise<void> {
    if (!this.localStream) {
      await this.startRoomAsInitiator(mediaType);
      return;
    }

    this.polite = false;
    this.clearIceTimers();
    this.iceRestartCount = 0;
    this.callbacks.onConnectionStateChange?.('connecting');
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // Ignore close error
      }
      this.pc = null;
    }

    this.pendingIceCandidates = [];
    const pc = this.createPeerConnection(true);

    for (const audioTrack of this.localStream.getAudioTracks()) {
      const audioSender = pc.addTrack(audioTrack, this.localStream);
      void tuneAudioSender(audioSender, 96_000);
    }

    const activeVideoTrack = this.isScreenSharing
      ? this.screenStream?.getVideoTracks()[0]
      : this.localStream.getVideoTracks()[0];
    if (activeVideoTrack) {
      const sender = pc.addTrack(activeVideoTrack, this.localStream);
      void this.applyVideoSenderLimits(sender, this.isScreenSharing ? 1_500_000 : 900_000);
    }

    await this.enqueueSignal(async () => {
      this.makingOffer = true;
      try {
        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true,
        });
        const sdpOut = await this.setLocalSdpWithOpus(pc, offer);
        await this.callbacks.onSignalOut?.({
          kind: 'offer',
          sdp: sdpOut,
          mediaType,
        });
      } finally {
        this.makingOffer = false;
      }
    });
  }

  public async handleIncomingSignal(signal: CallSignalPayload): Promise<void> {
    if (!this.pc) {
      // Queue early offer/ICE arriving while camera/mic permission prompt is still open
      if (this.prePcSignals.length < 100) {
        this.prePcSignals.push(signal);
      }
      return;
    }
    return this.enqueueSignal(async () => {
      const pc = this.pc;
      if (!pc) return;

      if (signal.kind === 'offer' || signal.kind === 'renegotiate') {
        if (!signal.sdp) return;
        const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
        if (offerCollision && !this.polite) {
          // Impolite peer drops colliding offer cleanly
          return;
        }
        if (offerCollision && this.polite) {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // Continue if rollback unnecessary
          }
        }
        await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        await this.flushPendingIce();
        const answer = await pc.createAnswer();
        const sdpOut = await this.setLocalSdpWithOpus(pc, answer);
        await this.callbacks.onSignalOut?.({
          kind: 'answer',
          sdp: sdpOut,
        });
        return;
      }

      if (signal.kind === 'answer') {
        if (!signal.sdp) return;
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
          await this.flushPendingIce();
        }
        return;
      }

      if (signal.kind === 'ice' && signal.candidate) {
        const candidate = signal.candidate as RTCIceCandidateInit;
        if (pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(candidate);
          } catch {
            // Ignore stale/incompatible ICE candidate
          }
        } else {
          this.pendingIceCandidates.push(candidate);
        }
      }
    });
  }

  private async flushPendingIce() {
    if (!this.pc || !this.pc.remoteDescription) return;
    const queue = this.pendingIceCandidates.splice(0);
    for (const c of queue) {
      try {
        await this.pc.addIceCandidate(c);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  public setMuted(muted: boolean) {
    this.isMuted = muted;
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }

  public async setVideoEnabled(enabled: boolean): Promise<boolean> {
    if (!this.localStream) return false;
    const existingTracks = this.localStream.getVideoTracks();
    if (existingTracks.length > 0) {
      existingTracks.forEach((t) => {
        t.enabled = enabled;
      });
      this.isVideoOn = enabled;
      this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));
      return enabled;
    }

    if (enabled && this.pc && this.trickleEnabled) {
      try {
        const dims = getPreferredCameraDimensions();
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.facingMode, ...dims },
        });
        if (this.destroyed || !this.localStream || !this.pc) {
          camStream.getTracks().forEach((t) => t.stop());
          return false;
        }
        const track = camStream.getVideoTracks()[0];
        if (track) {
          await ensurePortraitTrackIfNeeded(track);
          if (this.destroyed || !this.localStream || !this.pc) {
            track.stop();
            return false;
          }
          this.localStream.addTrack(track);
          this.isVideoOn = true;
          this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));

          const transceiver = this.findVideoTransceiver();
          if (transceiver) {
            const needsRenegotiate =
              !transceiver.sender.track ||
              (transceiver.direction !== 'sendrecv' && transceiver.direction !== 'sendonly');
            transceiver.direction = 'sendrecv';
            await transceiver.sender.replaceTrack(track);
            void this.applyVideoSenderLimits(transceiver.sender, 900_000);
            if (needsRenegotiate) {
              await this.sendRenegotiateOffer(false);
            }
          } else {
            const sender = this.pc.addTrack(track, this.localStream);
            void this.applyVideoSenderLimits(sender, 900_000);
            await this.sendRenegotiateOffer(false);
          }
          return true;
        }
      } catch {
        return false;
      }
    }
    return this.isVideoOn;
  }

  public async switchCamera(): Promise<void> {
    if (!this.localStream || !this.pc) return;

    const oldTracks = this.localStream.getVideoTracks();
    const currentTrack = oldTracks[0] || null;
    const currentSettings = currentTrack?.getSettings?.() || {};
    const currentDeviceId = currentSettings.deviceId || '';
    const currentFacing = currentSettings.facingMode || this.facingMode;
    const nextFacing: 'user' | 'environment' =
      currentFacing === 'environment' ? 'user' : 'environment';

    // Locate video sender BEFORE stopping tracks so replaceTrack always has a handle
    const videoSender =
      this.pc.getSenders().find((s) => s.track?.kind === 'video') ||
      this.pc
        .getTransceivers()
        .find((t) => t.receiver.track?.kind === 'video' || t.sender.track?.kind === 'video')
        ?.sender ||
      null;

    // Discover available video input devices (handles both mobile front/back and multi-cam desktop)
    let nextDeviceId: string | null = null;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
      if (videoInputs.length > 1) {
        const curIdx = videoInputs.findIndex((d) => d.deviceId === currentDeviceId);
        const target = videoInputs[(curIdx + 1) % videoInputs.length];
        if (target?.deviceId && target.deviceId !== currentDeviceId) {
          nextDeviceId = target.deviceId;
        }
      }
    } catch {
      // Fall back to facingMode constraints below
    }

    // IMPORTANT on Android/iOS: release hardware camera before opening the other lens
    for (const old of oldTracks) {
      old.stop();
      this.localStream.removeTrack(old);
    }

    const dims = getPreferredCameraDimensions();
    const attempts: MediaTrackConstraints[] = [];
    if (nextDeviceId) {
      attempts.push({
        deviceId: { exact: nextDeviceId },
        ...dims,
      });
    }
    attempts.push(
      { facingMode: { exact: nextFacing }, ...dims },
      { facingMode: nextFacing, ...dims },
      { video: true } as any
    );

    let newStream: MediaStream | null = null;
    let lastError: unknown = null;
    for (const videoConstraint of attempts) {
      if (this.destroyed) break;
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint === (attempts[attempts.length - 1]) ? true : videoConstraint,
          audio: false,
        });
        if (this.destroyed) {
          newStream.getTracks().forEach((t) => t.stop());
          newStream = null;
          return;
        }
        if (newStream.getVideoTracks().length > 0) break;
      } catch (err) {
        lastError = err;
      }
    }

    const newTrack = newStream?.getVideoTracks()[0];
    if (!newTrack) {
      this.isVideoOn = false;
      this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));
      throw lastError instanceof Error
        ? lastError
        : new Error('Tidak dapat mengganti kamera pada perangkat ini.');
    }

    await ensurePortraitTrackIfNeeded(newTrack);
    if (this.destroyed || !this.localStream || !this.pc) {
      newTrack.stop();
      return;
    }
    this.facingMode =
      (newTrack.getSettings?.().facingMode as 'user' | 'environment' | undefined) || nextFacing;
    this.localStream.addTrack(newTrack);

    if (videoSender) {
      await videoSender.replaceTrack(newTrack);
    } else {
      this.pc.addTrack(newTrack, this.localStream);
      const activePc = this.pc;
      await this.enqueueSignal(async () => {
        if (this.destroyed || !activePc) return;
        this.makingOffer = true;
        try {
          const offer = await activePc.createOffer();
          const sdpOut = await this.setLocalSdpWithOpus(activePc, offer);
          await this.callbacks.onSignalOut?.({
            kind: 'renegotiate',
            sdp: sdpOut,
            mediaType: 'VIDEO',
          });
        } finally {
          this.makingOffer = false;
        }
      });
    }

    this.isVideoOn = true;
    this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));
  }

  public async setScreenShare(enabled: boolean): Promise<boolean> {
    if (!this.pc || !this.trickleEnabled) return false;
    if (!enabled) {
      this.screenStream?.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
      this.callbacks.onScreenShareChange?.(false);
      const camTrack = this.isVideoOn ? this.localStream?.getVideoTracks()[0] || null : null;
      const transceiver = this.findVideoTransceiver();
      if (transceiver) {
        await transceiver.sender.replaceTrack(camTrack);
        if (!camTrack) {
          transceiver.direction = transceiver.currentDirection === 'sendrecv' ? 'recvonly' : 'inactive';
          await this.sendRenegotiateOffer(false).catch(() => {});
        } else {
          void this.applyVideoSenderLimits(transceiver.sender, 900_000);
        }
      }
      this.notifyLocalStreamUpdated(this.localStream ? new MediaStream(this.localStream.getTracks()) : null);
      return false;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Browser tidak mendukung berbagi layar.');
    }

    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    if (this.destroyed || !this.pc) {
      screen.getTracks().forEach((t) => t.stop());
      return false;
    }
    const screenTrack = screen.getVideoTracks()[0];
    if (!screenTrack) return false;
    this.screenStream = screen;
    this.isScreenSharing = true;
    this.callbacks.onScreenShareChange?.(true);

    screenTrack.onended = () => {
      void this.setScreenShare(false);
    };

    const transceiver = this.findVideoTransceiver();
    if (transceiver) {
      const needsRenegotiate =
        !transceiver.sender.track ||
        (transceiver.direction !== 'sendrecv' && transceiver.direction !== 'sendonly');
      transceiver.direction = 'sendrecv';
      await transceiver.sender.replaceTrack(screenTrack);
      void this.applyVideoSenderLimits(transceiver.sender, 1_500_000);
      if (needsRenegotiate) {
        await this.sendRenegotiateOffer(false);
      }
    } else if (this.localStream) {
      const sender = this.pc.addTrack(screenTrack, this.localStream);
      void this.applyVideoSenderLimits(sender, 1_500_000);
      await this.sendRenegotiateOffer(false);
    }
    this.notifyLocalStreamUpdated(screen);
    return true;
  }

  public getState() {
    return {
      isMuted: this.isMuted,
      isVideoOn: this.isVideoOn,
      isScreenSharing: this.isScreenSharing,
    };
  }

  public destroy() {
    this.destroyed = true;
    this.clearIceTimers();
    this.prePcSignals = [];
    this.stopWsRelayIfNativeConnected();
    this.pendingIceCandidates = [];
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    this.callbacks.onIceWarning?.(null);
    this.callbacks.onLocalStream?.(null);
    this.callbacks.onRemoteStream?.(null);
    this.callbacks.onConnectionStateChange?.('disconnected');
  }
}
