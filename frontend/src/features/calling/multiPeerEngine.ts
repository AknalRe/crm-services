import type {
  CallIceServer,
  CallMediaType,
  CallParticipantInfo,
  CallSignalPayload,
} from '../../types';
import {
  ensurePortraitTrackIfNeeded,
  getPreferredCameraDimensions,
  hasTurnServerConfigured,
  WebRtcConnectionState,
} from './webrtcEngine';
import {
  buildOptimalAudioConstraints,
  enhanceOpusSdp,
  tuneAudioSender,
} from './audioQuality';
import { WsMediaRelayClient, type WsRelayAuth } from './wsMediaFallback';

export interface RemotePeerState {
  participantId: string;
  role: 'agent' | 'guest';
  displayName: string;
  stream: MediaStream;
  connectionState: WebRtcConnectionState;
  muted?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
}

export type MultiPeerSignalOut = {
  kind: 'offer' | 'answer' | 'ice' | 'renegotiate' | 'participant_state';
  sdp?: string;
  candidate?: Record<string, unknown>;
  mediaType?: CallMediaType;
  fromParticipantId: string;
  toParticipantId?: string;
  muted?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
};

export interface MultiPeerEngineCallbacks {
  onLocalStream?: (stream: MediaStream | null) => void;
  onRemotePeersChange?: (peers: RemotePeerState[]) => void;
  onConnectionStateChange?: (state: WebRtcConnectionState) => void;
  onScreenShareChange?: (sharing: boolean) => void;
  onIceWarning?: (warning: string | null) => void;
  relayAuth?: WsRelayAuth;
  onSignalOut?: (signal: MultiPeerSignalOut) => void | Promise<void>;
}

interface InternalPeerEntry {
  participantId: string;
  role: 'agent' | 'guest';
  displayName: string;
  pc: RTCPeerConnection;
  remoteStream: MediaStream;
  pendingIce: RTCIceCandidateInit[];
  connectionState: WebRtcConnectionState;
  polite: boolean;
  makingOffer: boolean;
  signalQueue: Promise<void>;
  iceRestartCount: number;
  iceStallTimer: ReturnType<typeof setTimeout> | null;
  disconnectRecoveryTimer: ReturnType<typeof setTimeout> | null;
  muted?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
}

/**
 * WebRTC mesh engine supporting N-to-N group voice & video rooms.
 * Maintains one RTCPeerConnection per remote participant with targeted SDP/ICE exchange.
 */
export class MultiPeerWebRtcEngine {
  private peers = new Map<string, InternalPeerEntry>();
  private localStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private wsRelay: WsMediaRelayClient | null = null;
  private relayFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private relayStreams = new Map<string, MediaStream>();
  private facingMode: 'user' | 'environment' = 'user';
  private isMuted = false;
  private isVideoOn = false;
  private isScreenSharing = false;
  private destroyed = false;
  private mediaType: CallMediaType = 'VOICE';

  constructor(
    private iceServers: CallIceServer[],
    private localParticipantId: string,
    private callbacks: MultiPeerEngineCallbacks
  ) {}

  public updateIceServers(iceServers: CallIceServer[]) {
    if (!Array.isArray(iceServers) || iceServers.length === 0) return;
    this.iceServers = iceServers;
    for (const entry of this.peers.values()) {
      try {
        entry.pc.setConfiguration({ iceServers });
      } catch {
        // Ignore configuration errors on closing connections
      }
    }
  }

  private activateWsRelayFallback() {
    if (this.destroyed || this.wsRelay || !this.callbacks.relayAuth) return;

    const relay = new WsMediaRelayClient(this.callbacks.relayAuth, {
      onPeerStreamChange: (pid, stream) => {
        if (this.destroyed) return;
        this.relayStreams.set(pid, stream);
        const entry = this.peers.get(pid);
        if (entry && entry.connectionState !== 'connected') {
          entry.connectionState = 'connected';
          this.callbacks.onIceWarning?.(null);
        }
        this.emitPeers();
      },
      onPeerMediaActive: (pid) => {
        if (this.destroyed) return;
        const entry = this.peers.get(pid);
        if (entry && entry.connectionState !== 'connected') {
          entry.connectionState = 'connected';
          this.callbacks.onIceWarning?.(null);
          this.emitPeers();
        }
      },
      onClosed: () => {
        this.wsRelay = null;
        this.relayStreams.clear();
      },
    });
    this.wsRelay = relay;
    relay.start(this.isScreenSharing ? this.screenStream || this.localStream : this.localStream, this.isScreenSharing);
  }

  private scheduleRelayFallbackIfStalled() {
    if (this.destroyed || this.wsRelay || this.relayFallbackTimer || !this.callbacks.relayAuth) return;
    this.relayFallbackTimer = setTimeout(() => {
      this.relayFallbackTimer = null;
      const anyNeedFallback = Array.from(this.peers.values()).some(
        (p) => p.connectionState !== 'connected'
      );
      if (anyNeedFallback) {
        this.activateWsRelayFallback();
      }
    }, 6000);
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

  private getSnapshot(): RemotePeerState[] {
    return Array.from(this.peers.values()).map((entry) => {
      const nativeTracks = entry.remoteStream.getTracks().filter((t) => t.readyState !== 'ended');
      const useRelayStream =
        entry.pc.connectionState !== 'connected' && this.relayStreams.has(entry.participantId);
      const activeStream = useRelayStream
        ? this.relayStreams.get(entry.participantId)!
        : new MediaStream(nativeTracks);
      return {
        participantId: entry.participantId,
        role: entry.role,
        displayName: entry.displayName,
        stream: activeStream,
        connectionState: entry.connectionState,
        muted: entry.muted,
        videoEnabled: entry.videoEnabled,
        screenSharing: entry.screenSharing,
      };
    });
  }

  private emitPeers() {
    if (this.destroyed) return;
    this.callbacks.onRemotePeersChange?.(this.getSnapshot());
    this.emitOverallConnectionState();
  }

  private emitOverallConnectionState() {
    if (this.destroyed) return;
    const states = Array.from(this.peers.values()).map((p) => p.connectionState);
    if (states.some((s) => s === 'connected')) {
      this.callbacks.onConnectionStateChange?.('connected');
      return;
    }
    if (states.some((s) => s === 'reconnecting')) {
      this.callbacks.onConnectionStateChange?.('reconnecting');
      return;
    }
    if (states.some((s) => s === 'connecting')) {
      this.callbacks.onConnectionStateChange?.('connecting');
      return;
    }
    if (states.length > 0 && states.every((s) => s === 'failed')) {
      this.callbacks.onConnectionStateChange?.('failed');
      return;
    }
    this.callbacks.onConnectionStateChange?.(states.length === 0 ? 'connecting' : 'disconnected');
  }

  private clearPeerTimers(entry: InternalPeerEntry) {
    if (entry.iceStallTimer) {
      clearTimeout(entry.iceStallTimer);
      entry.iceStallTimer = null;
    }
    if (entry.disconnectRecoveryTimer) {
      clearTimeout(entry.disconnectRecoveryTimer);
      entry.disconnectRecoveryTimer = null;
    }
  }

  private enqueuePeerSignal<T>(entry: InternalPeerEntry, fn: () => Promise<T>): Promise<T> {
    const run = entry.signalQueue.then(fn, fn);
    entry.signalQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private findVideoTransceiver(pc: RTCPeerConnection): RTCRtpTransceiver | null {
    return (
      pc
        .getTransceivers()
        .find(
          (t) =>
            t.sender.track?.kind === 'video' ||
            t.receiver.track?.kind === 'video' ||
            t.mid === '1'
        ) || null
    );
  }

  private async applyVideoSenderLimits(
    sender: RTCRtpSender | null,
    maxBitrate = 700_000
  ): Promise<void> {
    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = maxBitrate;
      await sender.setParameters(params);
    } catch {
      // Browser may reject dynamic sender limits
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
        // Fallback to unmodified SDP if rejected
      }
    }
    await pc.setLocalDescription(desc);
    return desc.sdp;
  }

  private attachLocalTracksToPc(pc: RTCPeerConnection) {
    if (!this.localStream) return;
    for (const audioTrack of this.localStream.getAudioTracks()) {
      const sender = pc.addTrack(audioTrack, this.localStream);
      void tuneAudioSender(sender, 96_000);
    }
    const activeVideo = this.isScreenSharing
      ? this.screenStream?.getVideoTracks()[0]
      : this.localStream.getVideoTracks()[0];
    if (activeVideo) {
      const sender = pc.addTrack(activeVideo, this.localStream);
      void this.applyVideoSenderLimits(sender, this.isScreenSharing ? 1_200_000 : 700_000);
    }
  }

  private sendRenegotiateOffer(entry: InternalPeerEntry, iceRestart = false): Promise<void> {
    return this.enqueuePeerSignal(entry, async () => {
      const pc = entry.pc;
      if (pc.signalingState === 'closed') return;
      entry.makingOffer = true;
      try {
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        const sdpOut = await this.setLocalSdpWithOpus(pc, offer);
        await this.callbacks.onSignalOut?.({
          kind: 'renegotiate',
          sdp: sdpOut,
          fromParticipantId: this.localParticipantId,
          toParticipantId: entry.participantId,
        });
      } finally {
        entry.makingOffer = false;
      }
    });
  }

  private triggerIceRestartIfAllowed(entry: InternalPeerEntry) {
    if (entry.iceRestartCount >= 2) {
      if (!hasTurnServerConfigured(this.iceServers)) {
        this.callbacks.onIceWarning?.(
          'Koneksi peserta terhambat jaringan/NAT. Disarankan menambahkan server TURN di Pengaturan.'
        );
      }
      return;
    }
    entry.iceRestartCount += 1;
    void this.sendRenegotiateOffer(entry, true).catch(() => {});
  }

  private closePeerEntry(participantId: string) {
    const existing = this.peers.get(participantId);
    if (!existing) return;
    this.clearPeerTimers(existing);
    existing.pc.ontrack = null;
    existing.pc.onicecandidate = null;
    existing.pc.oniceconnectionstatechange = null;
    existing.pc.onconnectionstatechange = null;
    try {
      existing.pc.close();
    } catch {
      // Ignore close error
    }
    this.peers.delete(participantId);
  }

  private createOrReplacePeer(info: {
    participantId: string;
    role: 'agent' | 'guest';
    displayName: string;
    muted?: boolean;
    videoEnabled?: boolean;
    screenSharing?: boolean;
  }): InternalPeerEntry {
    this.closePeerEntry(info.participantId);

    const pc = new RTCPeerConnection({
      iceServers:
        this.iceServers.length > 0
          ? (this.iceServers as RTCIceServer[])
          : [{ urls: 'stun:stun.l.google.com:19302' }],
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle',
    });

    const entry: InternalPeerEntry = {
      participantId: info.participantId,
      role: info.role,
      displayName: info.displayName,
      pc,
      remoteStream: new MediaStream(),
      pendingIce: [],
      connectionState: 'connecting',
      polite: this.localParticipantId < info.participantId,
      makingOffer: false,
      signalQueue: Promise.resolve(),
      iceRestartCount: 0,
      iceStallTimer: null,
      disconnectRecoveryTimer: null,
      muted: info.muted,
      videoEnabled: info.videoEnabled,
      screenSharing: info.screenSharing,
    };

    pc.ontrack = (ev) => {
      if (ev.track) {
        if (!entry.remoteStream.getTracks().some((t) => t.id === ev.track.id)) {
          entry.remoteStream.addTrack(ev.track);
        }
        ev.track.onunmute = () => this.emitPeers();
        ev.track.onmute = () => this.emitPeers();
        ev.track.onended = () => {
          entry.remoteStream.removeTrack(ev.track);
          this.emitPeers();
        };
      }
      if (ev.streams && ev.streams[0]) {
        for (const t of ev.streams[0].getTracks()) {
          if (!entry.remoteStream.getTracks().some((existing) => existing.id === t.id)) {
            entry.remoteStream.addTrack(t);
          }
        }
      }
      this.emitPeers();
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.callbacks.onSignalOut?.({
          kind: 'ice',
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
          fromParticipantId: this.localParticipantId,
          toParticipantId: entry.participantId,
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        this.clearPeerTimers(entry);
        entry.iceRestartCount = 0;
        this.callbacks.onIceWarning?.(null);
      } else if (iceState === 'checking' && !entry.iceStallTimer) {
        this.scheduleRelayFallbackIfStalled();
        entry.iceStallTimer = setTimeout(() => {
          entry.iceStallTimer = null;
          if (pc.iceConnectionState === 'checking' || pc.iceConnectionState === 'disconnected') {
            if (!hasTurnServerConfigured(this.iceServers) && !this.wsRelay) {
              this.callbacks.onIceWarning?.(
                'Koneksi media langsung terhambat NAT. Mengalihkan ke relay server...'
              );
            }
            if (!entry.polite) {
              this.triggerIceRestartIfAllowed(entry);
            }
          }
        }, 7000);
      } else if (iceState === 'disconnected' && !entry.disconnectRecoveryTimer) {
        entry.disconnectRecoveryTimer = setTimeout(() => {
          entry.disconnectRecoveryTimer = null;
          if (pc.iceConnectionState === 'disconnected' && !entry.polite) {
            this.triggerIceRestartIfAllowed(entry);
          }
        }, 2500);
      } else if (iceState === 'failed') {
        this.activateWsRelayFallback();
        if (!entry.polite) {
          this.triggerIceRestartIfAllowed(entry);
        }
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      const hasRelayFallback = Boolean(this.wsRelay && this.relayStreams.has(entry.participantId));
      if (st === 'connected') {
        this.clearPeerTimers(entry);
        this.callbacks.onIceWarning?.(null);
        entry.connectionState = 'connected';
      } else if (st === 'connecting') {
        if (!hasRelayFallback) entry.connectionState = 'connecting';
        this.scheduleRelayFallbackIfStalled();
      } else if (st === 'disconnected') {
        if (!hasRelayFallback) entry.connectionState = 'reconnecting';
      } else if (st === 'failed') {
        this.activateWsRelayFallback();
        if (!hasRelayFallback) entry.connectionState = 'failed';
      } else if (st === 'closed') {
        if (!hasRelayFallback) entry.connectionState = 'disconnected';
      }
      this.emitPeers();
    };

    this.attachLocalTracksToPc(pc);
    this.peers.set(info.participantId, entry);
    this.emitPeers();
    return entry;
  }

  public async acquireLocalMedia(opts: { video: boolean; mediaType?: CallMediaType }): Promise<MediaStream> {
    if (opts.mediaType) {
      this.mediaType = opts.mediaType;
    } else {
      this.mediaType = opts.video ? 'VIDEO' : 'VOICE';
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Browser tidak mendukung akses mikrofon/kamera. Pastikan halaman dibuka melalui HTTPS.'
      );
    }

    const dims = getPreferredCameraDimensions();
    const constraints: MediaStreamConstraints = {
      audio: buildOptimalAudioConstraints(),
      video: opts.video ? { facingMode: this.facingMode, ...dims } : false,
    };

    let acquired: MediaStream;
    try {
      acquired = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err: any) {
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
    this.callbacks.onConnectionStateChange?.('connecting');
    return this.localStream;
  }

  public async connectToExistingPeers(
    participants: CallParticipantInfo[],
    mediaType: CallMediaType
  ): Promise<void> {
    this.mediaType = mediaType;
    const targets = participants.filter((p) => p.participantId !== this.localParticipantId);
    for (const peerInfo of targets) {
      await this.connectToPeer(peerInfo, true, mediaType);
    }
  }

  public async connectToPeer(
    peerInfo: CallParticipantInfo,
    initiateOffer: boolean,
    mediaType: CallMediaType
  ): Promise<void> {
    if (peerInfo.participantId === this.localParticipantId || this.destroyed) return;
    const entry = this.createOrReplacePeer(peerInfo);
    if (!initiateOffer) return;

    await this.enqueuePeerSignal(entry, async () => {
      entry.makingOffer = true;
      try {
        const offer = await entry.pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true,
        });
        const sdpOut = await this.setLocalSdpWithOpus(entry.pc, offer);
        await this.callbacks.onSignalOut?.({
          kind: 'offer',
          sdp: sdpOut,
          mediaType,
          fromParticipantId: this.localParticipantId,
          toParticipantId: peerInfo.participantId,
        });
      } finally {
        entry.makingOffer = false;
      }
    });
  }

  private async flushPendingIce(entry: InternalPeerEntry) {
    if (!entry.pc.remoteDescription) return;
    const queue = entry.pendingIce.splice(0);
    for (const c of queue) {
      try {
        await entry.pc.addIceCandidate(c);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  public async handleIncomingSignal(signal: CallSignalPayload): Promise<void> {
    if (this.destroyed) return;

    if (
      signal.toParticipantId &&
      signal.toParticipantId !== this.localParticipantId &&
      !(
        this.localParticipantId === 'agent' && signal.toParticipantId.startsWith('agent')
      )
    ) {
      return;
    }

    const fromPid =
      signal.fromParticipantId ||
      (signal.from === 'agent' ? 'agent' : '');
    if (fromPid && fromPid === this.localParticipantId) return;

    if (signal.kind === 'participant_joined') {
      if (signal.participant && signal.participant.participantId !== this.localParticipantId) {
        // Prepare peer slot and wait cleanly for the newcomer's offer
        this.createOrReplacePeer(signal.participant);
      }
      return;
    }

    if (signal.kind === 'participant_left') {
      if (fromPid) {
        this.closePeerEntry(fromPid);
        this.emitPeers();
      }
      return;
    }

    if (signal.kind === 'participant_state') {
      if (fromPid) {
        const entry = this.peers.get(fromPid);
        if (entry) {
          if (signal.muted !== undefined) entry.muted = signal.muted;
          if (signal.videoEnabled !== undefined) entry.videoEnabled = signal.videoEnabled;
          if (signal.screenSharing !== undefined) entry.screenSharing = signal.screenSharing;
          this.emitPeers();
        }
      }
      return;
    }

    if (signal.kind === 'rejoin') {
      if (fromPid) {
        const info: CallParticipantInfo = signal.participant || {
          participantId: fromPid,
          role: signal.from === 'agent' ? 'agent' : 'guest',
          displayName: signal.fromDisplayName || (signal.from === 'agent' ? 'CS' : 'Peserta'),
          joinedAt: signal.sentAt,
        };
        this.createOrReplacePeer(info);
      }
      return;
    }

    if (!fromPid) return;

    let entry = this.peers.get(fromPid);
    if (!entry && (signal.kind === 'offer' || signal.kind === 'renegotiate' || signal.kind === 'ice')) {
      entry = this.createOrReplacePeer({
        participantId: fromPid,
        role: signal.from === 'agent' ? 'agent' : 'guest',
        displayName: signal.fromDisplayName || (signal.from === 'agent' ? 'CS' : 'Peserta'),
      });
    }
    if (!entry) return;

    await this.enqueuePeerSignal(entry, async () => {
      const pc = entry!.pc;
      if (pc.signalingState === 'closed') return;

      if (signal.kind === 'offer' || signal.kind === 'renegotiate') {
        if (!signal.sdp) return;
        const offerCollision = entry!.makingOffer || pc.signalingState !== 'stable';
        if (offerCollision && !entry!.polite) {
          return;
        }
        if (offerCollision && entry!.polite) {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // Continue if rollback not needed
          }
        }
        await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        await this.flushPendingIce(entry!);
        const answer = await pc.createAnswer();
        const sdpOut = await this.setLocalSdpWithOpus(pc, answer);
        await this.callbacks.onSignalOut?.({
          kind: 'answer',
          sdp: sdpOut,
          fromParticipantId: this.localParticipantId,
          toParticipantId: fromPid,
        });
        return;
      }

      if (signal.kind === 'answer') {
        if (!signal.sdp) return;
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
          await this.flushPendingIce(entry!);
        }
        return;
      }

      if (signal.kind === 'ice' && signal.candidate) {
        const candidate = signal.candidate as RTCIceCandidateInit;
        if (pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(candidate);
          } catch {
            // Ignore stale ICE
          }
        } else {
          entry!.pendingIce.push(candidate);
        }
      }
    });
  }

  private emitParticipantStateSignal() {
    void this.callbacks.onSignalOut?.({
      kind: 'participant_state',
      fromParticipantId: this.localParticipantId,
      muted: this.isMuted,
      videoEnabled: this.isVideoOn,
      screenSharing: this.isScreenSharing,
    });
  }

  public setMuted(muted: boolean) {
    this.isMuted = muted;
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
    this.emitParticipantStateSignal();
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
      this.emitParticipantStateSignal();
      return enabled;
    }

    if (enabled) {
      try {
        const dims = getPreferredCameraDimensions();
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.facingMode, ...dims },
        });
        if (this.destroyed || !this.localStream) {
          camStream.getTracks().forEach((t) => t.stop());
          return false;
        }
        const track = camStream.getVideoTracks()[0];
        if (track) {
          await ensurePortraitTrackIfNeeded(track);
          if (this.destroyed || !this.localStream) {
            track.stop();
            return false;
          }
          this.localStream.addTrack(track);
          this.isVideoOn = true;
          this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));

          for (const entry of this.peers.values()) {
            const transceiver = this.findVideoTransceiver(entry.pc);
            if (transceiver) {
              const needsRenegotiate =
                !transceiver.sender.track ||
                (transceiver.direction !== 'sendrecv' && transceiver.direction !== 'sendonly');
              transceiver.direction = 'sendrecv';
              await transceiver.sender.replaceTrack(track);
              void this.applyVideoSenderLimits(transceiver.sender, 700_000);
              if (needsRenegotiate) {
                await this.sendRenegotiateOffer(entry, false);
              }
            } else {
              const sender = entry.pc.addTrack(track, this.localStream);
              void this.applyVideoSenderLimits(sender, 700_000);
              await this.sendRenegotiateOffer(entry, false);
            }
          }
          this.emitParticipantStateSignal();
          return true;
        }
      } catch {
        return false;
      }
    }

    return this.isVideoOn;
  }

  public async switchCamera(): Promise<void> {
    if (!this.localStream) return;

    const oldTracks = this.localStream.getVideoTracks();
    const currentTrack = oldTracks[0] || null;
    const currentSettings = currentTrack?.getSettings?.() || {};
    const currentDeviceId = currentSettings.deviceId || '';
    const currentFacing = currentSettings.facingMode || this.facingMode;
    const nextFacing: 'user' | 'environment' =
      currentFacing === 'environment' ? 'user' : 'environment';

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
      // Fallback to facingMode constraints
    }

    for (const old of oldTracks) {
      old.stop();
      this.localStream.removeTrack(old);
    }

    const dims = getPreferredCameraDimensions();
    const attempts: MediaTrackConstraints[] = [];
    if (nextDeviceId) {
      attempts.push({ deviceId: { exact: nextDeviceId }, ...dims });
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
          video: videoConstraint === attempts[attempts.length - 1] ? true : videoConstraint,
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
    if (this.destroyed || !this.localStream) {
      newTrack.stop();
      return;
    }
    this.facingMode =
      (newTrack.getSettings?.().facingMode as 'user' | 'environment' | undefined) || nextFacing;
    this.localStream.addTrack(newTrack);

    for (const entry of this.peers.values()) {
      const videoSender =
        entry.pc.getSenders().find((s) => s.track?.kind === 'video') ||
        this.findVideoTransceiver(entry.pc)?.sender ||
        null;
      if (videoSender) {
        await videoSender.replaceTrack(newTrack);
      } else {
        entry.pc.addTrack(newTrack, this.localStream);
        await this.sendRenegotiateOffer(entry, false);
      }
    }

    this.isVideoOn = true;
    this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));
  }

  public async setScreenShare(enabled: boolean): Promise<boolean> {
    if (!this.localStream) return false;

    if (!enabled) {
      this.screenStream?.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
      this.callbacks.onScreenShareChange?.(false);
      const camTrack = this.isVideoOn ? this.localStream.getVideoTracks()[0] || null : null;

      for (const entry of this.peers.values()) {
        const transceiver = this.findVideoTransceiver(entry.pc);
        if (transceiver) {
          await transceiver.sender.replaceTrack(camTrack);
          if (!camTrack) {
            transceiver.direction =
              transceiver.currentDirection === 'sendrecv' ? 'recvonly' : 'inactive';
            await this.sendRenegotiateOffer(entry, false).catch(() => {});
          } else {
            void this.applyVideoSenderLimits(transceiver.sender, 700_000);
          }
        }
      }

      this.notifyLocalStreamUpdated(new MediaStream(this.localStream.getTracks()));
      this.emitParticipantStateSignal();
      return false;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Browser tidak mendukung berbagi layar.');
    }

    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    if (this.destroyed || !this.localStream) {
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

    for (const entry of this.peers.values()) {
      const transceiver = this.findVideoTransceiver(entry.pc);
      if (transceiver) {
        const needsRenegotiate =
          !transceiver.sender.track ||
          (transceiver.direction !== 'sendrecv' && transceiver.direction !== 'sendonly');
        transceiver.direction = 'sendrecv';
        await transceiver.sender.replaceTrack(screenTrack);
        void this.applyVideoSenderLimits(transceiver.sender, 1_200_000);
        if (needsRenegotiate) {
          await this.sendRenegotiateOffer(entry, false);
        }
      } else {
        const sender = entry.pc.addTrack(screenTrack, this.localStream);
        void this.applyVideoSenderLimits(sender, 1_200_000);
        await this.sendRenegotiateOffer(entry, false);
      }
    }

    this.notifyLocalStreamUpdated(screen);
    this.emitParticipantStateSignal();
    return true;
  }

  public getState() {
    return {
      isMuted: this.isMuted,
      isVideoOn: this.isVideoOn,
      isScreenSharing: this.isScreenSharing,
      mediaType: this.mediaType,
      peerCount: this.peers.size,
    };
  }

  public destroy() {
    this.destroyed = true;
    if (this.relayFallbackTimer) {
      clearTimeout(this.relayFallbackTimer);
      this.relayFallbackTimer = null;
    }
    if (this.wsRelay) {
      this.wsRelay.destroy();
      this.wsRelay = null;
    }
    this.relayStreams.clear();
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    for (const pid of Array.from(this.peers.keys())) {
      this.closePeerEntry(pid);
    }
    this.callbacks.onIceWarning?.(null);
    this.callbacks.onLocalStream?.(null);
    this.callbacks.onRemotePeersChange?.([]);
    this.callbacks.onConnectionStateChange?.('disconnected');
  }
}
