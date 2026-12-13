import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemotePeerState } from './multiPeerEngine';

export interface CallPipOptions {
  active: boolean;
  title: string;
  subtitle: string;
  timerText: string;
  remoteVideoEl: HTMLVideoElement | null;
  localStream?: MediaStream | null;
  remoteStream?: MediaStream | null;
  remotePeers?: RemotePeerState[];
  isGroup?: boolean;
  hasRemoteVideo: boolean;
  isMuted: boolean;
  isVideoOn: boolean;
  isScreenSharing?: boolean;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onHangup: () => void;
}

interface FloatingWindowState {
  win: Window;
  isDocPip: boolean;
  stageEl: HTMLElement;
  timerEl: HTMLElement;
  titleEl: HTMLElement;
  muteBtn: HTMLButtonElement;
  videoBtn: HTMLButtonElement;
  videoEls: Map<string, HTMLVideoElement>;
}

const PORTRAIT_PIP_W = 300;
const PORTRAIT_PIP_H = 534;

function hasLiveVideoTrack(stream: MediaStream | null | undefined): boolean {
  return Boolean(
    stream && stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled && !t.muted)
  );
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

function drawPortraitCoverOrContain(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  fit: 'cover' | 'contain'
) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || dw <= 0 || dh <= 0) return;

  const vr = vw / vh;
  const br = dw / dh;
  if (fit === 'cover') {
    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;
    if (vr > br) {
      sw = vh * br;
      sx = (vw - sw) / 2;
    } else {
      sh = vw / br;
      sy = (vh - sh) / 2;
    }
    ctx.drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh);
    return;
  }

  let rw = dw;
  let rh = dh;
  if (vr > br) rh = dw / vr;
  else rw = dh * vr;
  ctx.drawImage(video, dx + (dw - rw) / 2, dy + (dh - rh) / 2, rw, rh);
}

async function waitForPlayableMetadata(v: HTMLVideoElement, timeoutMs = 280): Promise<void> {
  if (v.readyState >= 1 && v.videoWidth > 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      v.removeEventListener('loadedmetadata', done);
      resolve();
    }, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      v.removeEventListener('loadedmetadata', done);
      resolve();
    };
    v.addEventListener('loadedmetadata', done);
  });
}

export function useCallBackgroundSupport(opts: CallPipOptions) {
  const [isInPip, setIsInPip] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasVideoRef = useRef<HTMLVideoElement | null>(null);
  const canvasTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sourceVideoPoolRef = useRef<Map<string, { stream: MediaStream; video: HTMLVideoElement }>>(
    new Map()
  );
  const floatingWinRef = useRef<FloatingWindowState | null>(null);
  const wakeLockRef = useRef<any>(null);
  const latestOptsRef = useRef(opts);
  latestOptsRef.current = opts;

  const isPipSupported = typeof window !== 'undefined' && typeof document !== 'undefined';

  const getPoolVideoEl = useCallback((key: string, stream: MediaStream): HTMLVideoElement => {
    const pool = sourceVideoPoolRef.current;
    const existing = pool.get(key);
    if (existing) {
      if (existing.stream !== stream) {
        existing.stream = stream;
        existing.video.srcObject = stream;
        void existing.video.play().catch(() => {});
      }
      return existing.video;
    }
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    v.srcObject = stream;
    void v.play().catch(() => {});
    pool.set(key, { stream, video: v });
    return v;
  }, []);

  const drawPortraitPipFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cur = latestOptsRef.current;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#0b141a';
    ctx.fillRect(0, 0, w, h);

    const peerTiles: Array<{ key: string; name: string; stream: MediaStream | null }> =
      cur.isGroup && cur.remotePeers && cur.remotePeers.length > 0
        ? cur.remotePeers.map((p) => ({
            key: `peer:${p.participantId}`,
            name: p.displayName,
            stream: p.stream,
          }))
        : cur.remoteStream
        ? [{ key: 'remote', name: cur.title, stream: cur.remoteStream }]
        : [];

    const activeVideoPeers = peerTiles.filter((t) => hasLiveVideoTrack(t.stream));

    if (activeVideoPeers.length > 0) {
      // Full-bleed edge-to-edge WhatsApp portrait stage
      const count = peerTiles.length;
      const cols = count <= 2 ? 1 : 2;
      const rows = Math.ceil(count / cols);
      const cellW = w / cols;
      const cellH = h / rows;

      peerTiles.forEach((tile, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = col * cellW;
        const y = row * cellH;
        const pad = count > 1 ? 2 : 0;
        if (tile.stream && hasLiveVideoTrack(tile.stream)) {
          const vel = getPoolVideoEl(tile.key, tile.stream);
          drawPortraitCoverOrContain(
            ctx,
            vel,
            x + pad,
            y + pad,
            cellW - pad * 2,
            cellH - pad * 2,
            isDisplayShareStream(tile.stream) ? 'contain' : 'cover'
          );
        } else {
          ctx.fillStyle = '#111b21';
          ctx.fillRect(x + pad, y + pad, cellW - pad * 2, cellH - pad * 2);
          ctx.fillStyle = '#f8fafc';
          ctx.font = '700 22px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(
            (tile.name || 'P').slice(0, 2).toUpperCase(),
            x + cellW / 2,
            y + cellH / 2
          );
        }

        if (count > 1) {
          ctx.fillStyle = 'rgba(0,0,0,0.6)';
          ctx.fillRect(x + 8, y + cellH - 26, Math.min(126, cellW - 16), 18);
          ctx.fillStyle = '#ffffff';
          ctx.font = '600 10px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(tile.name.slice(0, 18), x + 12, y + cellH - 17);
        }
      });

      // Local portrait PiP corner (WhatsApp floating self-view)
      if (cur.localStream && (cur.isVideoOn || cur.isScreenSharing) && hasLiveVideoTrack(cur.localStream)) {
        const lVel = getPoolVideoEl('local', cur.localStream);
        const pipW = cur.isScreenSharing ? 108 : 74;
        const pipH = cur.isScreenSharing ? 62 : 98;
        const px = w - pipW - 12;
        const py = h - pipH - 44;
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(px, py, pipW, pipH, 10);
        ctx.fillStyle = '#020617';
        ctx.fill();
        ctx.clip();
        drawPortraitCoverOrContain(
          ctx,
          lVel,
          px,
          py,
          pipW,
          pipH,
          cur.isScreenSharing ? 'contain' : 'cover'
        );
        ctx.restore();
        ctx.strokeStyle = 'rgba(255,255,255,0.4)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(px, py, pipW, pipH, 10);
        ctx.stroke();
      }
    } else {
      // Portrait WhatsApp-style audio call centerpiece
      ctx.beginPath();
      ctx.arc(w / 2, h / 2 - 22, 42, 0, Math.PI * 2);
      ctx.fillStyle = '#1f2c34';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 26px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((cur.title || 'P').slice(0, 2).toUpperCase(), w / 2, h / 2 - 21);

      ctx.fillStyle = '#ffffff';
      ctx.font = '600 15px system-ui, -apple-system, sans-serif';
      ctx.fillText(cur.title.slice(0, 22), w / 2, h / 2 + 38);
    }

    // Translucent top overlay gradient
    const topGrad = ctx.createLinearGradient(0, 0, 0, 56);
    topGrad.addColorStop(0, 'rgba(0, 0, 0, 0.78)');
    topGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, w, 56);

    ctx.beginPath();
    ctx.arc(16, 20, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#34d399';
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cur.title.slice(0, 22), 25, 16);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '500 10px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(cur.isMuted ? `${cur.timerText}  •  Mic Mati` : cur.timerText, 25, 31);

    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }, [getPoolVideoEl]);

  const stopCanvasPip = useCallback(() => {
    if (canvasTimerRef.current) {
      clearInterval(canvasTimerRef.current);
      canvasTimerRef.current = null;
    }
    if (canvasVideoRef.current) {
      const stream = canvasVideoRef.current.srcObject as MediaStream | null;
      stream?.getTracks().forEach((t) => t.stop());
      canvasVideoRef.current.srcObject = null;
      canvasVideoRef.current.remove();
      canvasVideoRef.current = null;
    }
    for (const entry of sourceVideoPoolRef.current.values()) {
      entry.video.srcObject = null;
    }
    sourceVideoPoolRef.current.clear();
    canvasRef.current = null;
  }, []);

  const syncFloatingWindowDom = useCallback(() => {
    const fw = floatingWinRef.current;
    if (!fw || fw.win.closed) return;
    const cur = latestOptsRef.current;
    const doc = fw.win.document;

    fw.titleEl.textContent = cur.title;
    fw.timerEl.textContent = cur.timerText;

    const svgMic =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
    const svgMicOff =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" x2="22" y1="2" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
    const svgCam =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>';
    const svgCamOff =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.66 6H14a2 2 0 0 1 2 2v2.5l5.248-3.062A.5.5 0 0 1 22 7.87v8.196"/><path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/><line x1="2" x2="22" y1="2" y2="22"/></svg>';

    fw.muteBtn.innerHTML = cur.isMuted ? svgMicOff : svgMic;
    fw.muteBtn.title = cur.isMuted ? 'Aktifkan mikrofon' : 'Bisukan mikrofon';
    fw.muteBtn.style.background = cur.isMuted ? '#ffffff' : 'rgba(255,255,255,0.14)';
    fw.muteBtn.style.color = cur.isMuted ? '#0f172a' : '#ffffff';

    fw.videoBtn.innerHTML = cur.isVideoOn ? svgCam : svgCamOff;
    fw.videoBtn.title = cur.isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera';
    fw.videoBtn.style.background = cur.isVideoOn ? 'rgba(255,255,255,0.24)' : 'rgba(255,255,255,0.14)';
    fw.videoBtn.style.color = cur.isVideoOn ? '#ffffff' : '#cbd5e1';

    const desiredKeys = new Set<string>();
    const peersToRender: Array<{ key: string; name: string; stream: MediaStream | null }> =
      cur.isGroup && cur.remotePeers && cur.remotePeers.length > 0
        ? cur.remotePeers.map((p) => ({
            key: `peer:${p.participantId}`,
            name: p.displayName,
            stream: p.stream,
          }))
        : [{ key: 'remote', name: cur.title, stream: cur.remoteStream || null }];

    const stage = fw.stageEl;
    stage.style.display = 'grid';
    stage.style.gridTemplateColumns = peersToRender.length >= 3 ? '1fr 1fr' : '1fr';
    stage.style.gap = peersToRender.length > 1 ? '4px' : '0px';

    peersToRender.forEach((tile) => {
      desiredKeys.add(tile.key);
      const escapedKey =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(tile.key)
          : tile.key.replace(/["\\]/g, '\\$&');
      let card = stage.querySelector(`[data-tile-key="${escapedKey}"]`) as HTMLElement | null;
      if (!card) {
        card = doc.createElement('div');
        card.setAttribute('data-tile-key', tile.key);
        card.style.cssText =
          peersToRender.length > 1
            ? 'position:relative;width:100%;height:100%;min-height:96px;background:#0b141a;border-radius:10px;overflow:hidden;display:flex;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,0.1);'
            : 'position:relative;width:100%;height:100%;background:#0b141a;overflow:hidden;display:flex;align-items:center;justify-content:center;';

        const vel = doc.createElement('video');
        vel.autoplay = true;
        vel.muted = true;
        vel.playsInline = true;
        vel.style.cssText = 'width:100%;height:100%;object-fit:cover;display:none;';
        card.appendChild(vel);

        const avatar = doc.createElement('div');
        avatar.className = 'avatar-fallback';
        avatar.style.cssText =
          'width:64px;height:64px;border-radius:999px;background:#1f2c34;border:1px solid rgba(255,255,255,0.16);color:#f8fafc;font-weight:700;font-size:20px;display:flex;align-items:center;justify-content:center;';
        card.appendChild(avatar);

        const badge = doc.createElement('span');
        badge.className = 'tile-label';
        badge.style.cssText =
          'position:absolute;bottom:8px;left:8px;padding:2px 8px;border-radius:999px;background:rgba(0,0,0,0.62);color:#fff;font-size:10px;font-weight:500;max-width:80%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        card.appendChild(badge);

        stage.appendChild(card);
        fw.videoEls.set(tile.key, vel);
      }

      const vel = fw.videoEls.get(tile.key)!;
      const avatar = card.querySelector('.avatar-fallback') as HTMLElement;
      const badge = card.querySelector('.tile-label') as HTMLElement;
      badge.textContent = tile.name;
      badge.style.display = peersToRender.length > 1 ? 'block' : 'none';
      avatar.textContent = (tile.name || 'P').slice(0, 2).toUpperCase();

      const live = hasLiveVideoTrack(tile.stream);
      if (live && tile.stream) {
        if (vel.srcObject !== tile.stream) {
          vel.srcObject = tile.stream;
          void vel.play().catch(() => {});
        }
        vel.style.objectFit = isDisplayShareStream(tile.stream) ? 'contain' : 'cover';
        vel.style.display = 'block';
        avatar.style.display = 'none';
      } else {
        vel.srcObject = null;
        vel.style.display = 'none';
        avatar.style.display = 'flex';
      }
    });

    // Clean removed group peers
    Array.from(stage.querySelectorAll('[data-tile-key]')).forEach((el) => {
      const k = el.getAttribute('data-tile-key') || '';
      if (!desiredKeys.has(k)) {
        el.remove();
        fw.videoEls.delete(k);
      }
    });

    // Floating WhatsApp-style self-view portrait PiP above control pill
    let localBox = doc.getElementById('local-pip-box') as HTMLElement | null;
    const showLocal = Boolean(
      cur.localStream && (cur.isVideoOn || cur.isScreenSharing) && hasLiveVideoTrack(cur.localStream)
    );
    if (showLocal && cur.localStream) {
      if (!localBox) {
        localBox = doc.createElement('div');
        localBox.id = 'local-pip-box';
        localBox.style.cssText =
          'position:absolute;bottom:76px;right:12px;width:74px;aspect-ratio:3/4;border-radius:12px;overflow:hidden;border:1.5px solid rgba(255,255,255,0.4);background:#020617;box-shadow:0 8px 24px rgba(0,0,0,0.55);z-index:15;';
        const lv = doc.createElement('video');
        lv.autoplay = true;
        lv.muted = true;
        lv.playsInline = true;
        lv.style.cssText = 'width:100%;height:100%;object-fit:cover;';
        localBox.appendChild(lv);
        doc.body.appendChild(localBox);
        fw.videoEls.set('local', lv);
      }
      const lv = fw.videoEls.get('local')!;
      if (lv.srcObject !== cur.localStream) {
        lv.srcObject = cur.localStream;
        void lv.play().catch(() => {});
      }
      if (cur.isScreenSharing) {
        localBox.style.width = '108px';
        localBox.style.aspectRatio = '16/9';
        lv.style.objectFit = 'contain';
        lv.style.transform = 'none';
      } else {
        localBox.style.width = '74px';
        localBox.style.aspectRatio = '3/4';
        lv.style.objectFit = 'cover';
        lv.style.transform = 'scaleX(-1)';
      }
      localBox.style.display = 'block';
    } else if (localBox) {
      localBox.style.display = 'none';
    }
  }, []);

  const mountPortraitWindowUi = useCallback(
    (win: Window, isDocPip: boolean) => {
      const doc = win.document;
      doc.title = `${latestOptsRef.current.title || 'Panggilan'} - CRM`;
      doc.documentElement.style.cssText =
        'margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b141a;';
      doc.body.innerHTML = '';
      doc.body.style.cssText =
        'margin:0;padding:0;background:#0b141a;color:#fff;font-family:system-ui,-apple-system,sans-serif;height:100%;width:100%;position:relative;overflow:hidden;user-select:none;';

      if (!isDocPip) {
        try {
          const chromeW = Math.max(0, win.outerWidth - win.innerWidth);
          const chromeH = Math.max(0, win.outerHeight - win.innerHeight);
          if (chromeW > 0 || chromeH > 0) {
            win.resizeTo(PORTRAIT_PIP_W + chromeW, PORTRAIT_PIP_H + chromeH);
          }
        } catch {
          // Ignore if browser blocks resizeTo
        }
      }

      const stageEl = doc.createElement('div');
      stageEl.style.cssText = 'position:absolute;inset:0;overflow:hidden;';

      // Translucent top overlay header (WhatsApp portrait style)
      const header = doc.createElement('div');
      header.style.cssText =
        'position:absolute;top:0;left:0;right:0;z-index:20;padding:10px 12px 18px;background:linear-gradient(180deg,rgba(0,0,0,0.78) 0%,rgba(0,0,0,0) 100%);display:flex;align-items:center;justify-content:space-between;gap:8px;pointer-events:none;';

      const leftMeta = doc.createElement('div');
      leftMeta.style.cssText = 'min-width:0;display:flex;align-items:center;gap:7px;';
      const dot = doc.createElement('span');
      dot.style.cssText =
        'width:7px;height:7px;border-radius:999px;background:#34d399;flex-shrink:0;';
      const titleEl = doc.createElement('div');
      titleEl.style.cssText =
        'font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 1px 2px rgba(0,0,0,0.5);';
      leftMeta.appendChild(dot);
      leftMeta.appendChild(titleEl);

      const timerEl = doc.createElement('span');
      timerEl.style.cssText =
        'font-size:11px;font-family:ui-monospace,monospace;color:#e2e8f0;flex-shrink:0;text-shadow:0 1px 2px rgba(0,0,0,0.5);';
      header.appendChild(leftMeta);
      header.appendChild(timerEl);

      // WhatsApp-style floating pill bottom controls
      const footerWrap = doc.createElement('div');
      footerWrap.style.cssText =
        'position:absolute;bottom:12px;left:0;right:0;z-index:20;display:flex;justify-content:center;pointer-events:none;';

      const footer = doc.createElement('div');
      footer.style.cssText =
        'pointer-events:auto;padding:6px 10px;border-radius:999px;background:rgba(31,44,52,0.92);border:1px solid rgba(255,255,255,0.12);backdrop-filter:blur(10px);box-shadow:0 10px 25px rgba(0,0,0,0.45);display:flex;align-items:center;gap:8px;';

      const makeBtn = (onClick: () => void, danger = false) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.style.cssText = danger
          ? 'width:40px;height:36px;border-radius:999px;border:none;background:#e11d48;color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;'
          : 'width:36px;height:36px;border-radius:999px;border:none;background:rgba(255,255,255,0.14);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;';
        b.onclick = onClick;
        return b;
      };

      const muteBtn = makeBtn(() => latestOptsRef.current.onToggleMute());
      const videoBtn = makeBtn(() => latestOptsRef.current.onToggleVideo());
      const hangupBtn = makeBtn(() => latestOptsRef.current.onHangup(), true);
      hangupBtn.title = 'Akhiri panggilan';
      hangupBtn.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.94-1.93a2 2 0 0 1 2.11-.45c.96.32 1.96.54 2.98.64A2 2 0 0 1 23 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" x2="2" y1="2" y2="22"/></svg>';

      footer.appendChild(muteBtn);
      footer.appendChild(videoBtn);
      footer.appendChild(hangupBtn);
      footerWrap.appendChild(footer);

      doc.body.appendChild(stageEl);
      doc.body.appendChild(header);
      doc.body.appendChild(footerWrap);

      const fw: FloatingWindowState = {
        win,
        isDocPip,
        stageEl,
        timerEl,
        titleEl,
        muteBtn,
        videoBtn,
        videoEls: new Map(),
      };
      floatingWinRef.current = fw;

      win.addEventListener('pagehide', () => {
        floatingWinRef.current = null;
        setIsInPip(false);
      });

      syncFloatingWindowDom();
      setIsInPip(true);
    },
    [syncFloatingWindowDom]
  );

  const closeFloatingWindow = useCallback(() => {
    const fw = floatingWinRef.current;
    if (!fw) return;
    floatingWinRef.current = null;
    try {
      fw.win.close();
    } catch {
      // ignore
    }
  }, []);

  const enterPip = useCallback(async (): Promise<boolean> => {
    const cur = latestOptsRef.current;

    if (floatingWinRef.current && !floatingWinRef.current.win.closed) {
      return true;
    }

    // Tier 1: Document Picture-in-Picture (Desktop Chrome/Edge - true always-on-top portrait window with controls)
    const docPip = (window as any).documentPictureInPicture;
    if (docPip && typeof docPip.requestWindow === 'function') {
      try {
        let pipWin: Window;
        try {
          pipWin = (await docPip.requestWindow({
            width: PORTRAIT_PIP_W,
            height: PORTRAIT_PIP_H,
            preferInitialWindowPlacement: true,
          })) as Window;
        } catch {
          pipWin = (await docPip.requestWindow({
            width: PORTRAIT_PIP_W,
            height: PORTRAIT_PIP_H,
          })) as Window;
        }
        mountPortraitWindowUi(pipWin, true);
        return true;
      } catch {
        // Fall through to Native Video PiP / Popup
      }
    }

    // Tier 2: Native Portrait Video Picture-in-Picture (Android Chrome / Mobile / Safari)
    try {
      const vid = cur.remoteVideoEl;
      const isDirectPortraitVideo =
        cur.hasRemoteVideo &&
        !cur.isGroup &&
        !cur.isVideoOn &&
        !cur.isScreenSharing &&
        vid &&
        vid.readyState >= 1 &&
        vid.videoHeight > vid.videoWidth * 1.25;

      if (isDirectPortraitVideo && vid) {
        if (typeof (vid as any).requestPictureInPicture === 'function') {
          await (vid as any).requestPictureInPicture();
          setIsInPip(true);
          return true;
        }
        if (typeof (vid as any).webkitSetPresentationMode === 'function') {
          (vid as any).webkitSetPresentationMode('picture-in-picture');
          setIsInPip(true);
          return true;
        }
      }

      if ((document as any).pictureInPictureEnabled) {
        if (!canvasRef.current) {
          const canvas = document.createElement('canvas');
          canvas.width = PORTRAIT_PIP_W;
          canvas.height = PORTRAIT_PIP_H;
          canvasRef.current = canvas;
        }
        drawPortraitPipFrame();

        if (!canvasVideoRef.current) {
          const v = document.createElement('video');
          v.muted = true;
          v.playsInline = true;
          v.style.position = 'fixed';
          v.style.width = '2px';
          v.style.height = '2px';
          v.style.opacity = '0.01';
          v.style.pointerEvents = 'none';
          document.body.appendChild(v);
          canvasVideoRef.current = v;
        }

        const fps = cur.hasRemoteVideo || cur.isVideoOn ? 10 : 2;
        const stream = (canvasRef.current as any).captureStream?.(fps) as MediaStream | undefined;
        if (stream) {
          canvasVideoRef.current.srcObject = stream;
          await canvasVideoRef.current.play();
          await waitForPlayableMetadata(canvasVideoRef.current, 280);
          await (canvasVideoRef.current as any).requestPictureInPicture();
          if (!canvasTimerRef.current) {
            canvasTimerRef.current = setInterval(drawPortraitPipFrame, cur.hasRemoteVideo || cur.isVideoOn ? 100 : 1000);
          }
          setIsInPip(true);
          return true;
        }
      }
    } catch {
      stopCanvasPip();
    }

    // Tier 3: Portrait Popup Window Fallback (works when PiP APIs blocked/unsupported)
    try {
      const left = Math.max(0, (window.screen?.availWidth || 1200) - PORTRAIT_PIP_W - 24);
      const top = 64;
      const popup = window.open(
        '',
        'reneo_call_overflow',
        `popup=yes,width=${PORTRAIT_PIP_W},height=${PORTRAIT_PIP_H},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`
      );
      if (popup) {
        mountPortraitWindowUi(popup, false);
        return true;
      }
    } catch {
      // Blocked by popup blocker
    }

    return false;
  }, [drawPortraitPipFrame, mountPortraitWindowUi, stopCanvasPip]);

  const exitPip = useCallback(async () => {
    closeFloatingWindow();
    try {
      if ((document as any).pictureInPictureElement) {
        await (document as any).exitPictureInPicture();
      }
    } catch {
      // ignore
    }
    stopCanvasPip();
    setIsInPip(false);
  }, [closeFloatingWindow, stopCanvasPip]);

  const exitPipRef = useRef(exitPip);
  exitPipRef.current = exitPip;

  const togglePip = useCallback(async () => {
    if (
      isInPip ||
      (document as any).pictureInPictureElement ||
      (floatingWinRef.current && !floatingWinRef.current.win.closed)
    ) {
      await exitPip();
      return false;
    }
    return enterPip();
  }, [isInPip, enterPip, exitPip]);

  // Keep open Portrait Floating Window DOM synced continuously
  useEffect(() => {
    if (!floatingWinRef.current) return;
    syncFloatingWindowDom();
  }, [
    opts.title,
    opts.timerText,
    opts.isMuted,
    opts.isVideoOn,
    opts.isScreenSharing,
    opts.localStream,
    opts.remoteStream,
    opts.remotePeers,
    syncFloatingWindowDom,
  ]);

  // Keep PiP state synchronized when user closes the OS PiP window manually
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onLeave = () => {
      setIsInPip(false);
      stopCanvasPip();
    };
    const onEnter = () => setIsInPip(true);
    document.addEventListener('leavepictureinpicture', onLeave, true);
    document.addEventListener('enterpictureinpicture', onEnter, true);
    return () => {
      document.removeEventListener('leavepictureinpicture', onLeave, true);
      document.removeEventListener('enterpictureinpicture', onEnter, true);
    };
  }, [stopCanvasPip]);

  // Media Session API: OS-level ongoing call notification + Auto-PiP on tab/app switch
  useEffect(() => {
    if (!opts.active || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.metadata = new MediaMetadata({
        title: opts.title,
        artist: opts.subtitle,
        album: 'Panggilan Aktif',
      });
      ms.playbackState = 'playing';
      (ms as any).setMicrophoneActive?.(!opts.isMuted);
      (ms as any).setCameraActive?.(opts.isVideoOn);

      const safeSetHandler = (action: string, fn: (() => void) | null) => {
        try {
          (ms as any).setActionHandler(action, fn);
        } catch {
          // Action not supported in this browser version
        }
      };

      safeSetHandler('togglemicrophone', () => latestOptsRef.current.onToggleMute());
      safeSetHandler('togglecamera', () => latestOptsRef.current.onToggleVideo());
      safeSetHandler('hangup', () => latestOptsRef.current.onHangup());
      safeSetHandler('enterpictureinpicture', () => {
        void enterPip();
      });

      return () => {
        safeSetHandler('togglemicrophone', null);
        safeSetHandler('togglecamera', null);
        safeSetHandler('hangup', null);
        safeSetHandler('enterpictureinpicture', null);
        try {
          ms.playbackState = 'none';
        } catch {
          // ignore
        }
      };
    } catch {
      return undefined;
    }
  }, [opts.active, opts.title, opts.subtitle, opts.isMuted, opts.isVideoOn, enterPip]);

  // Screen Wake Lock so mobile devices don't sleep mid-call
  useEffect(() => {
    if (!opts.active || typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let released = false;

    const acquire = async () => {
      if (released) return;
      try {
        const lock = await (navigator as any).wakeLock.request('screen');
        if (released) {
          await lock?.release?.().catch(() => {});
          return;
        }
        wakeLockRef.current = lock;
      } catch {
        // Wake lock denied or unsupported
      }
    };

    void acquire();
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void acquire();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      released = true;
      document.removeEventListener('visibilitychange', onVis);
      try {
        void wakeLockRef.current?.release?.();
      } catch {
        // ignore
      }
      wakeLockRef.current = null;
    };
  }, [opts.active]);

  // Cleanup PiP when call ends or component unmounts
  useEffect(() => {
    if (!opts.active) {
      void exitPip();
    }
  }, [opts.active, exitPip]);

  useEffect(() => {
    return () => {
      void exitPipRef.current();
    };
  }, []);

  return {
    isPipSupported,
    isInPip,
    togglePip,
    enterPip,
    exitPip,
  };
}
