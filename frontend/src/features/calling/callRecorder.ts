import type { RemotePeerState } from './multiPeerEngine';

export interface RecordedCallResult {
  blob: Blob;
  mimeType: string;
  mediaKind: 'audio' | 'video';
  durationSec: number;
  fileName: string;
}

export interface RecorderStartOptions {
  mode: 'audio' | 'video';
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  remotePeers: RemotePeerState[];
  isGroup: boolean;
  localName?: string;
  remoteName?: string;
  onElapsedChange?: (sec: number) => void;
  onMaxSizeReached?: () => void;
}

interface AttachedAudioTrack {
  trackId: string;
  source: MediaStreamAudioSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
}

interface VideoElementEntry {
  stream: MediaStream;
  video: HTMLVideoElement;
}

const MAX_RECORDING_BYTES = 43 * 1024 * 1024;

function pickSupportedRecorderMime(mode: 'audio' | 'video'): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates =
    mode === 'video'
      ? [
          'video/webm;codecs=vp8,opus',
          'video/webm;codecs=vp9,opus',
          'video/webm',
          'video/mp4',
        ]
      : [
          'audio/webm;codecs=opus',
          'audio/webm',
          'audio/ogg;codecs=opus',
          'audio/mp4',
        ];
  for (const c of candidates) {
    if (typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(c)) {
      return c;
    }
  }
  return '';
}

const PORTRAIT_CANVAS_WIDTH = 720;
const PORTRAIT_CANVAS_HEIGHT = 1280;

function detectCanvasDimensions(_opts: RecorderStartOptions): { width: number; height: number } {
  // Always record call videos in native portrait 9:16 orientation (matching the CRM call & pop-out UI)
  return { width: PORTRAIT_CANVAS_WIDTH, height: PORTRAIT_CANVAS_HEIGHT };
}

function drawContainOrCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  fit: 'contain' | 'cover'
) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || dw <= 0 || dh <= 0) return;

  const videoRatio = vw / vh;
  const boxRatio = dw / dh;

  if (fit === 'cover') {
    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;
    if (videoRatio > boxRatio) {
      sw = vh * boxRatio;
      sx = (vw - sw) / 2;
    } else {
      sh = vw / boxRatio;
      sy = (vh - sh) / 2;
    }
    ctx.drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh);
    return;
  }

  let rw = dw;
  let rh = dh;
  if (videoRatio > boxRatio) {
    rh = dw / videoRatio;
  } else {
    rw = dh * videoRatio;
  }
  const rx = dx + (dw - rw) / 2;
  const ry = dy + (dh - rh) / 2;
  ctx.drawImage(video, rx, ry, rw, rh);
}

function isDisplayShareStream(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  return stream.getVideoTracks().some((t) => {
    try {
      const settings = t.getSettings?.() as (MediaTrackSettings & { displaySurface?: string }) | undefined;
      return Boolean(settings?.displaySurface);
    } catch {
      return false;
    }
  });
}

/**
 * Mixes local and remote audio (+ optional multi-peer / PiP video canvas) on the CRM agent side
 * into a downloadable & archivable WebM recording.
 */
export class CallSessionRecorder {
  private audioCtx: AudioContext | null = null;
  private destNode: MediaStreamAudioDestinationNode | null = null;
  private masterCompressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private keepaliveOsc: OscillatorNode | null = null;
  private keepaliveGain: GainNode | null = null;
  private attachedAudio = new Map<string, AttachedAudioTrack>();
  private streamTrackListeners: Array<{ stream: MediaStream; handler: () => void }> = [];
  private mediaRecorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private totalBytes = 0;
  private mode: 'audio' | 'video' = 'audio';
  private startedAt = 0;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private drawTimer: ReturnType<typeof setInterval> | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private canvasStream: MediaStream | null = null;
  private videoHostEl: HTMLDivElement | null = null;
  private videoPool = new Map<string, VideoElementEntry>();
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private remotePeers: RemotePeerState[] = [];
  private isGroup = false;
  private localName = 'CS';
  private remoteName = 'Pelanggan';
  private maxSizeTriggered = false;
  private stopPromise: Promise<RecordedCallResult | null> | null = null;
  private resolveStop: ((res: RecordedCallResult | null) => void) | null = null;

  public async start(opts: RecorderStartOptions): Promise<void> {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Browser ini belum mendukung fitur perekaman MediaRecorder.');
    }

    const AudioCtxClass =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxClass) {
      throw new Error('Browser tidak mendukung AudioContext untuk merekam panggilan.');
    }

    this.mode = opts.mode;
    this.isGroup = opts.isGroup;
    this.localName = opts.localName || 'CS';
    this.remoteName = opts.remoteName || 'Pelanggan';
    this.chunks = [];
    this.totalBytes = 0;
    this.maxSizeTriggered = false;

    let ctx: AudioContext;
    try {
      ctx = new AudioCtxClass({ sampleRate: 48000 });
    } catch {
      ctx = new AudioCtxClass();
    }
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    this.audioCtx = ctx;
    this.destNode = ctx.createMediaStreamDestination();

    const masterCompressor = ctx.createDynamicsCompressor();
    masterCompressor.threshold.value = -18;
    masterCompressor.knee.value = 12;
    masterCompressor.ratio.value = 3.5;
    masterCompressor.attack.value = 0.005;
    masterCompressor.release.value = 0.15;

    const masterGain = ctx.createGain();
    masterGain.gain.value = 1.15;

    masterCompressor.connect(masterGain);
    masterGain.connect(this.destNode);
    this.masterCompressor = masterCompressor;
    this.masterGain = masterGain;

    // Keep destination stream active even during silent pauses so MediaRecorder never stalls
    try {
      const osc = ctx.createOscillator();
      osc.frequency.value = 1;
      const keepGain = ctx.createGain();
      keepGain.gain.value = 0.00001;
      osc.connect(keepGain);
      keepGain.connect(this.destNode);
      osc.start();
      this.keepaliveOsc = osc;
      this.keepaliveGain = keepGain;
    } catch {
      // ignore optional keepalive
    }

    this.updateSources({
      localStream: opts.localStream,
      remoteStream: opts.remoteStream,
      remotePeers: opts.remotePeers,
    });

    const recordStream = new MediaStream();
    for (const audioTrack of this.destNode.stream.getAudioTracks()) {
      recordStream.addTrack(audioTrack);
    }

    if (this.mode === 'video') {
      const dims = detectCanvasDimensions(opts);
      const canvas = document.createElement('canvas');
      canvas.width = dims.width;
      canvas.height = dims.height;
      this.canvas = canvas;
      this.renderCanvasFrame();
      this.drawTimer = setInterval(() => this.renderCanvasFrame(), 40);
      this.canvasStream = canvas.captureStream(25);
      const canvasVideoTrack = this.canvasStream.getVideoTracks()[0];
      if (canvasVideoTrack) {
        recordStream.addTrack(canvasVideoTrack);
      }
    }

    const mimeType = pickSupportedRecorderMime(this.mode);
    const recorderOpts: MediaRecorderOptions = {};
    if (mimeType) recorderOpts.mimeType = mimeType;
    if (this.mode === 'video') {
      recorderOpts.videoBitsPerSecond = 1_800_000;
      recorderOpts.audioBitsPerSecond = 128_000;
    } else {
      recorderOpts.audioBitsPerSecond = 128_000;
    }

    try {
      const recorder = new MediaRecorder(recordStream, recorderOpts);
      this.mediaRecorder = recorder;
      this.startedAt = Date.now();

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          this.chunks.push(ev.data);
          this.totalBytes += ev.data.size;
          if (this.totalBytes >= MAX_RECORDING_BYTES && !this.maxSizeTriggered) {
            this.maxSizeTriggered = true;
            opts.onMaxSizeReached?.();
          }
        }
      };

      recorder.onerror = () => {
        this.cleanupInternals();
        this.resolveStop?.(null);
        this.resolveStop = null;
        this.stopPromise = null;
      };

      recorder.onstop = () => {
        const finalMime =
          (recorder.mimeType || mimeType || (this.mode === 'video' ? 'video/webm' : 'audio/webm'))
            .split(';')[0]
            .trim() || (this.mode === 'video' ? 'video/webm' : 'audio/webm');
        const durationSec = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
        const blob = new Blob(this.chunks, { type: finalMime });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const ext = finalMime.includes('mp4')
          ? '.mp4'
          : finalMime.includes('ogg')
          ? '.ogg'
          : '.webm';
        const fileName = `rekaman-${this.mode === 'video' ? 'vc' : 'telepon'}-${stamp}${ext}`;

        const result: RecordedCallResult | null =
          blob.size > 0
            ? {
                blob,
                mimeType: finalMime,
                mediaKind: this.mode,
                durationSec,
                fileName,
              }
            : null;

        this.cleanupInternals();
        this.resolveStop?.(result);
        this.resolveStop = null;
        this.stopPromise = null;
      };

      this.elapsedTimer = setInterval(() => {
        opts.onElapsedChange?.(Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)));
      }, 500);

      recorder.start(1000);
    } catch (err) {
      this.cleanupInternals();
      throw err;
    }
  }

  private clearStreamTrackListeners() {
    for (const entry of this.streamTrackListeners) {
      entry.stream.removeEventListener('addtrack', entry.handler);
      entry.stream.removeEventListener('removetrack', entry.handler);
    }
    this.streamTrackListeners = [];
  }

  private bindStreamTrackListeners() {
    this.clearStreamTrackListeners();
    const bind = (stream: MediaStream | null) => {
      if (!stream) return;
      const handler = () => {
        this.updateSources({
          localStream: this.localStream,
          remoteStream: this.remoteStream,
          remotePeers: this.remotePeers,
        });
      };
      stream.addEventListener('addtrack', handler);
      stream.addEventListener('removetrack', handler);
      this.streamTrackListeners.push({ stream, handler });
    };
    bind(this.localStream);
    bind(this.remoteStream);
    for (const p of this.remotePeers) {
      bind(p.stream);
    }
  }

  public updateSources(sources: {
    localStream: MediaStream | null;
    remoteStream: MediaStream | null;
    remotePeers: RemotePeerState[];
  }) {
    this.localStream = sources.localStream;
    this.remoteStream = sources.remoteStream;
    this.remotePeers = sources.remotePeers;
    this.bindStreamTrackListeners();

    if (!this.audioCtx || !this.destNode) return;
    const mixTarget: AudioNode = this.masterCompressor || this.destNode;

    const currentTracks = new Map<string, { track: MediaStreamTrack; isLocal: boolean }>();
    const collect = (stream: MediaStream | null, isLocal: boolean) => {
      if (!stream) return;
      for (const track of stream.getAudioTracks()) {
        if (track.readyState === 'live') {
          currentTracks.set(track.id, { track, isLocal });
        }
      }
    };

    collect(sources.localStream, true);
    collect(sources.remoteStream, false);
    for (const p of sources.remotePeers) {
      collect(p.stream, false);
    }

    for (const [trackId, entry] of this.attachedAudio.entries()) {
      if (!currentTracks.has(trackId)) {
        try {
          entry.source.disconnect();
          entry.filter.disconnect();
          entry.gain.disconnect();
        } catch {
          // ignore
        }
        this.attachedAudio.delete(trackId);
      }
    }

    for (const [trackId, info] of currentTracks.entries()) {
      if (!this.attachedAudio.has(trackId)) {
        try {
          const singleStream = new MediaStream([info.track]);
          const source = this.audioCtx.createMediaStreamSource(singleStream);
          const filter = this.audioCtx.createBiquadFilter();
          filter.type = 'highpass';
          filter.frequency.value = 85;
          filter.Q.value = 0.7;

          const gain = this.audioCtx.createGain();
          gain.gain.value = info.isLocal ? 1.0 : 1.2;

          source.connect(filter);
          filter.connect(gain);
          gain.connect(mixTarget);
          this.attachedAudio.set(trackId, { trackId, source, filter, gain });
        } catch {
          // Ignore unavailable track source
        }
      }
    }
  }

  private ensureVideoHostEl(): HTMLDivElement | null {
    if (typeof document === 'undefined') return null;
    if (this.videoHostEl && this.videoHostEl.isConnected) return this.videoHostEl;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.01;pointer-events:none;overflow:hidden;';
    document.body.appendChild(host);
    this.videoHostEl = host;
    return host;
  }

  private getOrCreateVideoEl(key: string, stream: MediaStream): HTMLVideoElement {
    const existing = this.videoPool.get(key);
    if (existing) {
      if (existing.stream !== stream) {
        existing.stream = stream;
        existing.video.srcObject = stream;
        void existing.video.play().catch(() => {});
      }
      return existing.video;
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = stream;
    const host = this.ensureVideoHostEl();
    if (host) {
      host.appendChild(video);
    }
    void video.play().catch(() => {});
    this.videoPool.set(key, { stream, video });
    return video;
  }

  private drawTileLabel(ctx: CanvasRenderingContext2D, label: string, x: number, y: number, h: number) {
    ctx.save();
    ctx.font = '600 18px sans-serif';
    const textW = ctx.measureText(label).width;
    const padX = 12;
    const boxW = Math.min(textW + padX * 2, 260);
    const boxH = 30;
    const bx = x + 12;
    const by = y + h - boxH - 12;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, bx + padX, by + 21, boxW - padX * 2);
    ctx.restore();
  }

  private drawAvatarPlaceholder(
    ctx: CanvasRenderingContext2D,
    name: string,
    x: number,
    y: number,
    w: number,
    h: number
  ) {
    ctx.save();
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(x, y, w, h);
    const radius = Math.min(w, h) * 0.14;
    const cx = x + w / 2;
    const cy = y + h / 2;
    ctx.fillStyle = '#334155';
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = `700 ${Math.max(18, Math.round(radius * 0.72))}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((name || 'P').slice(0, 2).toUpperCase(), cx, cy);
    ctx.restore();
  }

  private renderCanvasFrame() {
    const canvas = this.canvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = canvas.width;
    const H = canvas.height;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, W, H);

    const hasLiveVideo = (s: MediaStream | null) =>
      Boolean(s && s.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled && !t.muted));

    if (this.isGroup || this.remotePeers.length > 0) {
      const tiles: Array<{ key: string; name: string; stream: MediaStream | null }> = this.remotePeers.map(
        (p) => ({
          key: `peer:${p.participantId}`,
          name: p.displayName,
          stream: p.stream,
        })
      );
      if (this.localStream && hasLiveVideo(this.localStream)) {
        tiles.push({
          key: 'local',
          name: `${this.localName} (Anda)`,
          stream: this.localStream,
        });
      }

      if (tiles.length === 0) {
        this.drawAvatarPlaceholder(ctx, this.remoteName, 0, 0, W, H);
        this.drawTileLabel(ctx, this.remoteName, 0, 0, H);
        return;
      }

      const isPortraitCanvas = H > W;
      const cols = isPortraitCanvas
        ? tiles.length <= 3
          ? 1
          : 2
        : tiles.length === 1
        ? 1
        : tiles.length <= 4
        ? 2
        : 3;
      const rows = Math.ceil(tiles.length / cols);
      const cellW = W / cols;
      const cellH = H / rows;

      tiles.forEach((tile, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = col * cellW;
        const y = row * cellH;
        const pad = 4;

        ctx.save();
        ctx.fillStyle = '#020617';
        ctx.fillRect(x + pad, y + pad, cellW - pad * 2, cellH - pad * 2);

        if (tile.stream && hasLiveVideo(tile.stream)) {
          const vel = this.getOrCreateVideoEl(tile.key, tile.stream);
          drawContainOrCover(
            ctx,
            vel,
            x + pad,
            y + pad,
            cellW - pad * 2,
            cellH - pad * 2,
            isDisplayShareStream(tile.stream) ? 'contain' : 'cover'
          );
        } else {
          this.drawAvatarPlaceholder(ctx, tile.name, x + pad, y + pad, cellW - pad * 2, cellH - pad * 2);
        }
        this.drawTileLabel(ctx, tile.name, x + pad, y + pad, cellH - pad * 2);
        ctx.restore();
      });
      return;
    }

    // 1-to-1 layout: full-bleed portrait remote stage + bottom-right portrait local PiP
    if (this.remoteStream && hasLiveVideo(this.remoteStream)) {
      const rVel = this.getOrCreateVideoEl('remote', this.remoteStream);
      drawContainOrCover(
        ctx,
        rVel,
        0,
        0,
        W,
        H,
        isDisplayShareStream(this.remoteStream) ? 'contain' : 'cover'
      );
    } else {
      this.drawAvatarPlaceholder(ctx, this.remoteName, 0, 0, W, H);
    }
    this.drawTileLabel(ctx, this.remoteName, 0, 0, H);

    if (this.localStream && hasLiveVideo(this.localStream)) {
      const lVel = this.getOrCreateVideoEl('local', this.localStream);
      const localIsScreen = isDisplayShareStream(this.localStream);
      const pipW = localIsScreen ? Math.round(W * 0.34) : Math.round(W * 0.25);
      const pipH = localIsScreen ? Math.round(pipW * (9 / 16)) : Math.round(pipW * (4 / 3));
      const margin = 20;
      const px = W - pipW - margin;
      const py = H - pipH - margin;

      ctx.save();
      ctx.fillStyle = '#020617';
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(px, py, pipW, pipH, 12);
      ctx.fill();
      ctx.clip();
      drawContainOrCover(ctx, lVel, px, py, pipW, pipH, localIsScreen ? 'contain' : 'cover');
      ctx.restore();

      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(px, py, pipW, pipH, 12);
      ctx.stroke();
      ctx.restore();
    }
  }

  public stop(): Promise<RecordedCallResult | null> {
    if (this.stopPromise) return this.stopPromise;
    const rec = this.mediaRecorder;
    if (!rec || rec.state === 'inactive') {
      this.cleanupInternals();
      return Promise.resolve(null);
    }

    this.stopPromise = new Promise<RecordedCallResult | null>((resolve) => {
      this.resolveStop = resolve;
      try {
        if (typeof rec.requestData === 'function' && rec.state === 'recording') {
          rec.requestData();
        }
        rec.stop();
      } catch {
        this.cleanupInternals();
        resolve(null);
      }
    });
    return this.stopPromise;
  }

  private cleanupInternals() {
    this.clearStreamTrackListeners();
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (this.drawTimer) {
      clearInterval(this.drawTimer);
      this.drawTimer = null;
    }
    if (this.canvasStream) {
      this.canvasStream.getTracks().forEach((t) => t.stop());
      this.canvasStream = null;
    }
    this.canvas = null;
    for (const entry of this.videoPool.values()) {
      entry.video.srcObject = null;
      entry.video.remove();
    }
    this.videoPool.clear();
    if (this.videoHostEl) {
      this.videoHostEl.remove();
      this.videoHostEl = null;
    }

    for (const entry of this.attachedAudio.values()) {
      try {
        entry.source.disconnect();
        entry.filter.disconnect();
        entry.gain.disconnect();
      } catch {
        // ignore
      }
    }
    this.attachedAudio.clear();

    if (this.keepaliveOsc) {
      try {
        this.keepaliveOsc.stop();
        this.keepaliveOsc.disconnect();
      } catch {
        // ignore
      }
      this.keepaliveOsc = null;
    }
    if (this.keepaliveGain) {
      try {
        this.keepaliveGain.disconnect();
      } catch {
        // ignore
      }
      this.keepaliveGain = null;
    }
    if (this.masterCompressor) {
      try {
        this.masterCompressor.disconnect();
      } catch {
        // ignore
      }
      this.masterCompressor = null;
    }
    if (this.masterGain) {
      try {
        this.masterGain.disconnect();
      } catch {
        // ignore
      }
      this.masterGain = null;
    }

    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.destNode = null;
    this.mediaRecorder = null;
  }
}
