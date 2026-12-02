import type { CallIceServer, CallMediaType, CallSignalPayload } from '../../types';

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
  onSignalOut?: (signal: {
    kind: 'offer' | 'answer' | 'ice' | 'renegotiate';
    sdp?: string;
    candidate?: Record<string, unknown>;
    mediaType?: CallMediaType;
  }) => void | Promise<void>;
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

function getPreferredCameraDimensions(): Pick<MediaTrackConstraints, 'width' | 'height' | 'aspectRatio'> {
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

async function ensurePortraitTrackIfNeeded(track: MediaStreamTrack | undefined | null): Promise<void> {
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
  private facingMode: 'user' | 'environment' = 'user';
  private isMuted = false;
  private isVideoOn = false;
  private isScreenSharing = false;
  private trickleEnabled = true;

  constructor(
    private iceServers: CallIceServer[],
    private callbacks: WebRtcEngineCallbacks
  ) {}

  private createPeerConnection(trickle: boolean): RTCPeerConnection {
    this.trickleEnabled = trickle;
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers.length > 0
        ? (this.iceServers as RTCIceServer[])
        : [{ urls: 'stun:stun.l.google.com:19302' }],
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

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected') this.callbacks.onConnectionStateChange?.('connected');
      else if (st === 'connecting') this.callbacks.onConnectionStateChange?.('connecting');
      else if (st === 'disconnected') this.callbacks.onConnectionStateChange?.('reconnecting');
      else if (st === 'failed') this.callbacks.onConnectionStateChange?.('failed');
      else if (st === 'closed') this.callbacks.onConnectionStateChange?.('disconnected');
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
      audio: opts.audioDeviceId
        ? { deviceId: { exact: opts.audioDeviceId }, echoCancellation: true, noiseSuppression: true }
        : { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: opts.video
        ? {
            facingMode: this.facingMode,
            ...dims,
          }
        : false,
    };

    try {
      this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err: any) {
      // Fallback to audio-only if camera failed on a video call
      if (opts.video) {
        this.localStream = await navigator.mediaDevices.getUserMedia({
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

    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
      await ensurePortraitTrackIfNeeded(videoTrack);
    }

    this.isVideoOn = this.localStream.getVideoTracks().length > 0;
    this.isMuted = false;
    this.callbacks.onLocalStream?.(this.localStream);
    return this.localStream;
  }

  private attachLocalTracks(pc: RTCPeerConnection) {
    if (!this.localStream) return;
    for (const track of this.localStream.getTracks()) {
      pc.addTrack(track, this.localStream);
    }
  }

  // Meta Cloud API: Create complete non-trickle SDP Offer (voice-only)
  public async createMetaOutboundOffer(): Promise<string> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: false });
    const pc = this.createPeerConnection(false);
    this.attachLocalTracks(pc);
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription?.sdp || offer.sdp || '';
  }

  // Meta Cloud API: Accept incoming remote SDP Offer and return complete non-trickle SDP Answer
  public async acceptMetaInboundOffer(remoteSdpOffer: string): Promise<string> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: false });
    const pc = this.createPeerConnection(false);
    this.attachLocalTracks(pc);
    await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdpOffer });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription?.sdp || answer.sdp || '';
  }

  // WebRTC Room: Prepare peer connection as initiator (creates offer and sends via signaling callback)
  public async startRoomAsInitiator(mediaType: CallMediaType): Promise<void> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: mediaType === 'VIDEO' });
    const pc = this.createPeerConnection(true);
    this.attachLocalTracks(pc);
    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: mediaType === 'VIDEO',
    });
    await pc.setLocalDescription(offer);
    await this.callbacks.onSignalOut?.({
      kind: 'offer',
      sdp: offer.sdp,
      mediaType,
    });
  }

  // WebRTC Room: Prepare peer connection as responder (waits for offer signal from remote peer)
  public async prepareRoomAsResponder(mediaType: CallMediaType): Promise<void> {
    this.callbacks.onConnectionStateChange?.('connecting');
    await this.acquireLocalMedia({ video: mediaType === 'VIDEO' });
    const pc = this.createPeerConnection(true);
    this.attachLocalTracks(pc);
  }

  // WebRTC Room: Rebuild RTCPeerConnection keeping existing localStream/screenStream (used when remote peer refreshes)
  public async restartPeerAsInitiator(mediaType: CallMediaType): Promise<void> {
    if (!this.localStream) {
      await this.startRoomAsInitiator(mediaType);
      return;
    }

    this.callbacks.onConnectionStateChange?.('connecting');
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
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
      pc.addTrack(audioTrack, this.localStream);
    }

    const activeVideoTrack = this.isScreenSharing
      ? this.screenStream?.getVideoTracks()[0]
      : this.localStream.getVideoTracks()[0];
    if (activeVideoTrack) {
      pc.addTrack(activeVideoTrack, this.localStream);
    }

    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    });
    await pc.setLocalDescription(offer);
    await this.callbacks.onSignalOut?.({
      kind: 'offer',
      sdp: offer.sdp,
      mediaType,
    });
  }

  public async handleIncomingSignal(signal: CallSignalPayload): Promise<void> {
    if (!this.pc) return;
    const pc = this.pc;

    if (signal.kind === 'offer' || signal.kind === 'renegotiate') {
      if (!signal.sdp) return;
      await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      await this.flushPendingIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.callbacks.onSignalOut?.({
        kind: 'answer',
        sdp: answer.sdp,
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
      this.callbacks.onLocalStream?.(new MediaStream(this.localStream.getTracks()));
      return enabled;
    }

    if (enabled && this.pc && this.trickleEnabled) {
      try {
        const dims = getPreferredCameraDimensions();
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.facingMode, ...dims },
        });
        const track = camStream.getVideoTracks()[0];
        if (track) {
          await ensurePortraitTrackIfNeeded(track);
          this.localStream.addTrack(track);
          this.pc.addTrack(track, this.localStream);
          this.isVideoOn = true;
          this.callbacks.onLocalStream?.(new MediaStream(this.localStream.getTracks()));
          const offer = await this.pc.createOffer();
          await this.pc.setLocalDescription(offer);
          await this.callbacks.onSignalOut?.({
            kind: 'renegotiate',
            sdp: offer.sdp,
            mediaType: 'VIDEO',
          });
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
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint === (attempts[attempts.length - 1]) ? true : videoConstraint,
          audio: false,
        });
        if (newStream.getVideoTracks().length > 0) break;
      } catch (err) {
        lastError = err;
      }
    }

    const newTrack = newStream?.getVideoTracks()[0];
    if (!newTrack) {
      throw lastError instanceof Error
        ? lastError
        : new Error('Tidak dapat mengganti kamera pada perangkat ini.');
    }

    await ensurePortraitTrackIfNeeded(newTrack);
    this.facingMode =
      (newTrack.getSettings?.().facingMode as 'user' | 'environment' | undefined) || nextFacing;
    this.localStream.addTrack(newTrack);

    if (videoSender) {
      await videoSender.replaceTrack(newTrack);
    } else {
      this.pc.addTrack(newTrack, this.localStream);
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      await this.callbacks.onSignalOut?.({
        kind: 'renegotiate',
        sdp: offer.sdp,
        mediaType: 'VIDEO',
      });
    }

    this.isVideoOn = true;
    this.callbacks.onLocalStream?.(new MediaStream(this.localStream.getTracks()));
  }

  public async setScreenShare(enabled: boolean): Promise<boolean> {
    if (!this.pc || !this.trickleEnabled) return false;
    if (!enabled) {
      this.screenStream?.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
      this.callbacks.onScreenShareChange?.(false);
      const camTrack = this.localStream?.getVideoTracks()[0] || null;
      const videoSender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (videoSender) {
        await videoSender.replaceTrack(camTrack);
      }
      this.callbacks.onLocalStream?.(this.localStream ? new MediaStream(this.localStream.getTracks()) : null);
      return false;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Browser tidak mendukung berbagi layar.');
    }

    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const screenTrack = screen.getVideoTracks()[0];
    if (!screenTrack) return false;
    this.screenStream = screen;
    this.isScreenSharing = true;
    this.callbacks.onScreenShareChange?.(true);

    screenTrack.onended = () => {
      void this.setScreenShare(false);
    };

    const videoSender =
      this.pc.getSenders().find((s) => s.track?.kind === 'video') ||
      this.pc
        .getTransceivers()
        .find((t) => t.receiver.track?.kind === 'video' || t.sender.track?.kind === 'video')
        ?.sender ||
      null;
    if (videoSender) {
      await videoSender.replaceTrack(screenTrack);
    } else if (this.localStream) {
      this.pc.addTrack(screenTrack, this.localStream);
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      await this.callbacks.onSignalOut?.({
        kind: 'renegotiate',
        sdp: offer.sdp,
        mediaType: 'VIDEO',
      });
    }
    this.callbacks.onLocalStream?.(screen);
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
    this.pendingIceCandidates = [];
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    this.callbacks.onLocalStream?.(null);
    this.callbacks.onRemoteStream?.(null);
    this.callbacks.onConnectionStateChange?.('disconnected');
  }
}
