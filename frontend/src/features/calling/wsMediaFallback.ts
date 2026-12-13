import { getApiBaseUrl } from '../../services/paths';
import { downsampleWithAntiAliasing } from './audioQuality';

export interface WsRelayAuth {
  callId?: string;
  guestToken?: string;
  participantId: string;
}

export interface WsRelayCallbacks {
  onRelayConnected?: (peersInRoom: string[]) => void;
  onPeerStreamChange?: (participantId: string, stream: MediaStream) => void;
  onPeerJoined?: (participantId: string) => void;
  onPeerLeft?: (participantId: string) => void;
  onPeerMediaActive?: (participantId: string) => void;
  onClosed?: () => void;
}

interface RemotePeerMediaSlot {
  participantId: string;
  stream: MediaStream;
  destNode: MediaStreamAudioDestinationNode | null;
  nextAudioTime: number;
  canvas: HTMLCanvasElement | null;
  canvasStream: MediaStream | null;
  decodingFrame: boolean;
}

const TARGET_SAMPLE_RATE = 24000;

/**
 * Automatic HTTPS/WSS Port-443 Media Relay Fallback when direct UDP/TURN ICE fails
 * behind mobile CGNAT, symmetric firewalls, or Cloudflare Tunnels.
 */
export class WsMediaRelayClient {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private captureSource: MediaStreamAudioSourceNode | null = null;
  private silentGain: GainNode | null = null;
  private captureVideoEl: HTMLVideoElement | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private videoTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private localStream: MediaStream | null = null;
  private isScreenSharing = false;
  private remotePeers = new Map<string, RemotePeerMediaSlot>();
  private closed = false;
  private encodingFrame = false;

  constructor(
    private auth: WsRelayAuth,
    private callbacks: WsRelayCallbacks
  ) {}

  public start(localStream: MediaStream | null, isScreenSharing = false) {
    if (this.closed || this.ws) return;
    this.localStream = localStream;
    this.isScreenSharing = isScreenSharing;

    const apiBase =
      typeof window !== 'undefined' ? getApiBaseUrl(window.location.pathname) : '/api';
    const wsProto =
      typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost = typeof window !== 'undefined' ? window.location.host : 'localhost';

    const params = new URLSearchParams();
    params.set('participantId', this.auth.participantId);
    if (this.auth.guestToken) {
      params.set('token', this.auth.guestToken);
    } else if (this.auth.callId) {
      params.set('callId', this.auth.callId);
    } else {
      return;
    }

    const endpoint = this.auth.guestToken ? '/public/calls/ws' : '/calls/ws';
    const wsUrl = `${wsProto}//${wsHost}${apiBase}${endpoint}?${params.toString()}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.setupAudioCapture();
      this.setupVideoCapture();
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ kind: 'ping' }));
        }
      }, 15_000);
    };

    ws.onmessage = (ev) => {
      if (this.closed) return;
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.kind === 'relay_connected') {
            const list: string[] = Array.isArray(msg.peers) ? msg.peers : [];
            for (const pid of list) {
              this.getOrCreateRemoteSlot(pid);
            }
            this.callbacks.onRelayConnected?.(list);
          } else if (msg.kind === 'relay_peer_joined' && msg.participantId) {
            this.getOrCreateRemoteSlot(String(msg.participantId));
            this.callbacks.onPeerJoined?.(String(msg.participantId));
          } else if (msg.kind === 'relay_peer_left' && msg.participantId) {
            this.removeRemoteSlot(String(msg.participantId));
            this.callbacks.onPeerLeft?.(String(msg.participantId));
          }
        } catch {
          // ignore malformed JSON
        }
        return;
      }

      if (ev.data instanceof ArrayBuffer) {
        this.handleBinaryPacket(new Uint8Array(ev.data));
      }
    };

    ws.onclose = () => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.teardownCapture();
      if (!this.closed) {
        this.callbacks.onClosed?.();
      }
    };

    ws.onerror = () => {
      // Handled by onclose
    };
  }

  public updateLocalStream(localStream: MediaStream | null, isScreenSharing = false) {
    this.localStream = localStream;
    this.isScreenSharing = isScreenSharing;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.teardownCapture();
      this.setupAudioCapture();
      this.setupVideoCapture();
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.audioCtx) {
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume().catch(() => {});
      }
      return this.audioCtx;
    }
    const AudioCtxClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxClass) return null;
    const ctx = new AudioCtxClass();
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    this.audioCtx = ctx;
    return ctx;
  }

  private setupAudioCapture() {
    if (!this.localStream) return;
    const audioTracks = this.localStream.getAudioTracks();
    if (audioTracks.length === 0) return;

    const ctx = this.ensureAudioContext();
    if (!ctx) return;

    try {
      const audioOnlyStream = new MediaStream([audioTracks[0]]);
      const source = ctx.createMediaStreamSource(audioOnlyStream);
      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 85;
      highpass.Q.value = 0.7;
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -20;
      compressor.knee.value = 12;
      compressor.ratio.value = 3;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.15;

      const proc = ctx.createScriptProcessor(2048, 1, 1);
      const zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;

      proc.onaudioprocess = (ev) => {
        if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const track = this.localStream?.getAudioTracks()?.[0];
        if (!track || !track.enabled) return;

        const input = ev.inputBuffer.getChannelData(0);
        const pcm16 = downsampleWithAntiAliasing(input, ctx.sampleRate, TARGET_SAMPLE_RATE);
        const packet = new Uint8Array(1 + pcm16.byteLength);
        packet[0] = 1; // kind = audio PCM16 24kHz
        packet.set(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength), 1);
        try {
          this.ws.send(packet.buffer);
        } catch {
          // ignore send errors
        }
      };

      source.connect(highpass);
      highpass.connect(compressor);
      compressor.connect(proc);
      proc.connect(zeroGain);
      zeroGain.connect(ctx.destination);

      this.captureSource = source;
      this.scriptNode = proc;
      this.silentGain = zeroGain;
    } catch {
      // Ignore Web Audio capture unavailability
    }
  }

  private setupVideoCapture() {
    if (!this.localStream) return;
    const videoTracks = this.localStream.getVideoTracks();
    if (videoTracks.length === 0) return;

    const videoEl = document.createElement('video');
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.autoplay = true;
    videoEl.srcObject = new MediaStream([videoTracks[0]]);
    void videoEl.play().catch(() => {});
    this.captureVideoEl = videoEl;

    const canvas = document.createElement('canvas');
    this.captureCanvas = canvas;

    this.videoTimer = setInterval(() => {
      if (
        this.closed ||
        this.encodingFrame ||
        !this.ws ||
        this.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      const activeTrack = this.localStream?.getVideoTracks()?.[0];
      if (!activeTrack || !activeTrack.enabled || activeTrack.readyState !== 'live') return;
      if (videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0) return;
      if (this.ws.bufferedAmount > 512_000) return;

      const maxDim = this.isScreenSharing ? 960 : 480;
      const scale = Math.min(1, maxDim / Math.max(videoEl.videoWidth, videoEl.videoHeight));
      const tw = Math.max(2, Math.round(videoEl.videoWidth * scale));
      const th = Math.max(2, Math.round(videoEl.videoHeight * scale));
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(videoEl, 0, 0, tw, th);

      this.encodingFrame = true;
      canvas.toBlob(
        async (blob) => {
          try {
            if (!blob || this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
            const buf = await blob.arrayBuffer();
            const packet = new Uint8Array(1 + buf.byteLength);
            packet[0] = 2; // kind = video frame
            packet.set(new Uint8Array(buf), 1);
            this.ws.send(packet.buffer);
          } catch {
            // ignore
          } finally {
            this.encodingFrame = false;
          }
        },
        'image/jpeg',
        this.isScreenSharing ? 0.72 : 0.58
      );
    }, 110);
  }

  private getOrCreateRemoteSlot(participantId: string): RemotePeerMediaSlot {
    let slot = this.remotePeers.get(participantId);
    if (slot) return slot;

    const ctx = this.ensureAudioContext();
    const destNode = ctx ? ctx.createMediaStreamDestination() : null;
    const stream = new MediaStream();
    if (destNode) {
      for (const t of destNode.stream.getAudioTracks()) {
        stream.addTrack(t);
      }
    }

    slot = {
      participantId,
      stream,
      destNode,
      nextAudioTime: ctx ? ctx.currentTime + 0.04 : 0,
      canvas: null,
      canvasStream: null,
      decodingFrame: false,
    };
    this.remotePeers.set(participantId, slot);
    this.callbacks.onPeerStreamChange?.(participantId, stream);
    return slot;
  }

  private removeRemoteSlot(participantId: string) {
    const slot = this.remotePeers.get(participantId);
    if (!slot) return;
    if (slot.canvasStream) {
      slot.canvasStream.getTracks().forEach((t) => t.stop());
    }
    this.remotePeers.delete(participantId);
  }

  private handleBinaryPacket(bytes: Uint8Array) {
    if (bytes.length < 3) return;
    const kind = bytes[0];
    const pidLen = bytes[1];
    if (2 + pidLen >= bytes.length) return;
    const pid = new TextDecoder().decode(bytes.subarray(2, 2 + pidLen));
    const payload = bytes.subarray(2 + pidLen);
    if (!pid || pid === this.auth.participantId) return;

    const slot = this.getOrCreateRemoteSlot(pid);
    this.callbacks.onPeerMediaActive?.(pid);

    if (kind === 1) {
      const ctx = this.ensureAudioContext();
      if (!ctx || !slot.destNode || payload.byteLength < 2) return;
      const sampleCount = Math.floor(payload.byteLength / 2);
      const view = new DataView(payload.buffer, payload.byteOffset, sampleCount * 2);
      const audioBuf = ctx.createBuffer(1, sampleCount, TARGET_SAMPLE_RATE);
      const ch = audioBuf.getChannelData(0);
      for (let i = 0; i < sampleCount; i += 1) {
        ch[i] = view.getInt16(i * 2, true) / 0x8000;
      }

      const now = ctx.currentTime;
      const didReset = slot.nextAudioTime < now || slot.nextAudioTime > now + 0.35;
      if (didReset) {
        slot.nextAudioTime = now + 0.03;
        const fadeSamples = Math.min(Math.floor(TARGET_SAMPLE_RATE * 0.002), Math.floor(sampleCount / 2));
        for (let i = 0; i < fadeSamples; i += 1) {
          const factor = i / Math.max(1, fadeSamples);
          ch[i] *= factor;
          ch[sampleCount - 1 - i] *= factor;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(slot.destNode);
      src.start(slot.nextAudioTime);
      slot.nextAudioTime += audioBuf.duration;
      return;
    }

    if (kind === 2 && !slot.decodingFrame) {
      slot.decodingFrame = true;
      const blob = new Blob([payload.slice()], { type: 'image/jpeg' });
      createImageBitmap(blob)
        .then((bmp) => {
          if (this.closed || this.remotePeers.get(pid) !== slot) {
            bmp.close();
            return;
          }
          if (!slot.canvas) {
            const c = document.createElement('canvas');
            c.width = bmp.width;
            c.height = bmp.height;
            slot.canvas = c;
            slot.canvasStream = c.captureStream(12);
            const vTrack = slot.canvasStream.getVideoTracks()[0];
            if (vTrack) {
              slot.stream.addTrack(vTrack);
              this.callbacks.onPeerStreamChange?.(
                slot.participantId,
                new MediaStream(slot.stream.getTracks())
              );
            }
          } else if (slot.canvas.width !== bmp.width || slot.canvas.height !== bmp.height) {
            slot.canvas.width = bmp.width;
            slot.canvas.height = bmp.height;
          }
          const cctx = slot.canvas.getContext('2d');
          cctx?.drawImage(bmp, 0, 0, slot.canvas.width, slot.canvas.height);
          bmp.close();
        })
        .catch(() => {})
        .finally(() => {
          slot.decodingFrame = false;
        });
    }
  }

  private teardownCapture() {
    if (this.videoTimer) {
      clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    if (this.captureVideoEl) {
      this.captureVideoEl.srcObject = null;
      this.captureVideoEl = null;
    }
    this.captureCanvas = null;
    if (this.captureSource) {
      try {
        this.captureSource.disconnect();
      } catch {
        // ignore
      }
      this.captureSource = null;
    }
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
      try {
        this.scriptNode.disconnect();
      } catch {
        // ignore
      }
      this.scriptNode = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // ignore
      }
      this.silentGain = null;
    }
  }

  public destroy() {
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.teardownCapture();
    for (const pid of Array.from(this.remotePeers.keys())) {
      this.removeRemoteSlot(pid);
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
