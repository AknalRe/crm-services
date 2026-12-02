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
const PORTRAIT_PIP_H = 520;

function hasLiveVideoTrack(stream: MediaStream | null | undefined): boolean {
  return Boolean(
    stream && stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled && !t.muted)
  );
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
    ctx.fillStyle = '#0f172a';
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
      // Render live participant video(s) inside vertical portrait frame
      const count = peerTiles.length;
      const cols = count <= 3 ? 1 : 2;
      const rows = Math.ceil(count / cols);
      const padTop = 44;
      const padBottom = 38;
      const stageH = h - padTop - padBottom;
      const cellW = w / cols;
      const cellH = stageH / rows;

      peerTiles.forEach((tile, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = col * cellW;
        const y = padTop + row * cellH;
        if (tile.stream && hasLiveVideoTrack(tile.stream)) {
          const vel = getPoolVideoEl(tile.key, tile.stream);
          const vw = vel.videoWidth || 3;
          const vh = vel.videoHeight || 4;
          const isLandscapeSrc = vw > vh * 1.25;
          drawPortraitCoverOrContain(
            ctx,
            vel,
            x + 2,
            y + 2,
            cellW - 4,
            cellH - 4,
            isLandscapeSrc ? 'contain' : 'cover'
          );
        } else {
          ctx.fillStyle = '#1e293b';
          ctx.fillRect(x + 2, y + 2, cellW - 4, cellH - 4);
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
          ctx.fillRect(x + 8, y + cellH - 24, Math.min(130, cellW - 16), 18);
          ctx.fillStyle = '#ffffff';
          ctx.font = '600 11px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(tile.name.slice(0, 18), x + 12, y + cellH - 15);
        }
      });

      // Local portrait PiP corner when video or screen share is active
      if (cur.localStream && (cur.isVideoOn || cur.isScreenSharing) && hasLiveVideoTrack(cur.localStream)) {
        const lVel = getPoolVideoEl('local', cur.localStream);
        const pipW = 72;
        const pipH = 96;
        const px = w - pipW - 10;
        const py = h - padBottom - pipH - 8;
        ctx.fillStyle = '#020617';
        ctx.fillRect(px - 1, py - 1, pipW + 2, pipH + 2);
        drawPortraitCoverOrContain(ctx, lVel, px, py, pipW, pipH, 'cover');
        ctx.strokeStyle = 'rgba(255,255,255,0.45)';
        ctx.lineWidth = 2;
        ctx.strokeRect(px, py, pipW, pipH);
      }
    } else {
      // Portrait audio call card
      ctx.beginPath();
      ctx.arc(w / 2, h / 2 - 20, 44, 0, Math.PI * 2);
      ctx.fillStyle = '#1e293b';
      ctx.fill();
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 28px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((cur.title || 'P').slice(0, 2).toUpperCase(), w / 2, h / 2 - 19);

      ctx.fillStyle = '#ffffff';
      ctx.font = '600 16px system-ui, -apple-system, sans-serif';
      ctx.fillText(cur.title.slice(0, 24), w / 2, h / 2 + 44);
    }

    // Top bar (portrait header)
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillRect(0, 0, w, 44);
    ctx.beginPath();
    ctx.arc(18, 22, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#34d399';
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 13px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(cur.title.slice(0, 22), 28, 17);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 11px system-ui, -apple-system, sans-serif';
    ctx.fillText(cur.subtitle.slice(0, 24), 28, 32);

    // Bottom status bar (timer & mic state)
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillRect(0, h - 38, w, 38);
    ctx.fillStyle = cur.isMuted ? '#fda4af' : '#6ee7b7';
    ctx.font = '600 12px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      cur.isMuted ? `${cur.timerText}  •  Mic Mati` : cur.timerText,
      w / 2,
      h - 19
    );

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

    fw.muteBtn.textContent = cur.isMuted ? 'Mic Mati' : 'Mic Aktif';
    fw.muteBtn.style.background = cur.isMuted ? '#dc2626' : '#1e293b';
    fw.muteBtn.style.borderColor = cur.isMuted ? '#ef4444' : '#334155';

    fw.videoBtn.textContent = cur.isVideoOn ? 'Kamera On' : 'Kamera Off';
    fw.videoBtn.style.background = cur.isVideoOn ? '#4f46e5' : '#1e293b';
    fw.videoBtn.style.borderColor = cur.isVideoOn ? '#6366f1' : '#334155';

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
    stage.style.gridTemplateColumns = peersToRender.length >= 4 ? '1fr 1fr' : '1fr';
    stage.style.gap = '6px';

    peersToRender.forEach((tile) => {
      desiredKeys.add(tile.key);
      let card = stage.querySelector(`[data-tile-key="${tile.key}"]`) as HTMLElement | null;
      if (!card) {
        card = doc.createElement('div');
        card.setAttribute('data-tile-key', tile.key);
        card.style.cssText =
          'position:relative;width:100%;height:100%;min-height:110px;background:#020617;border-radius:10px;overflow:hidden;display:flex;align-items:center;justify-content:center;border:1px solid #334155;';

        const vel = doc.createElement('video');
        vel.autoplay = true;
        vel.muted = true;
        vel.playsInline = true;
        vel.style.cssText = 'width:100%;height:100%;object-fit:cover;display:none;';
        card.appendChild(vel);

        const avatar = doc.createElement('div');
        avatar.className = 'avatar-fallback';
        avatar.style.cssText =
          'width:56px;height:56px;border-radius:999px;background:#1e293b;border:1px solid #475569;color:#f8fafc;font-weight:700;font-size:18px;display:flex;align-items:center;justify-content:center;';
        card.appendChild(avatar);

        const badge = doc.createElement('span');
        badge.className = 'tile-label';
        badge.style.cssText =
          'position:absolute;bottom:6px;left:6px;padding:2px 7px;border-radius:6px;background:rgba(0,0,0,0.65);color:#fff;font-size:11px;font-weight:500;max-width:86%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        card.appendChild(badge);

        stage.appendChild(card);
        fw.videoEls.set(tile.key, vel);
      }

      const vel = fw.videoEls.get(tile.key)!;
      const avatar = card.querySelector('.avatar-fallback') as HTMLElement;
      const badge = card.querySelector('.tile-label') as HTMLElement;
      badge.textContent = tile.name;
      avatar.textContent = (tile.name || 'P').slice(0, 2).toUpperCase();

      const live = hasLiveVideoTrack(tile.stream);
      if (live && tile.stream) {
        if (vel.srcObject !== tile.stream) {
          vel.srcObject = tile.stream;
          void vel.play().catch(() => {});
        }
        const isWide = vel.videoWidth > vel.videoHeight * 1.3;
        vel.style.objectFit = isWide ? 'contain' : 'cover';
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

    // Local PiP corner inside portrait floating window
    let localBox = doc.getElementById('local-pip-box') as HTMLElement | null;
    const showLocal = Boolean(
      cur.localStream && (cur.isVideoOn || cur.isScreenSharing) && hasLiveVideoTrack(cur.localStream)
    );
    if (showLocal && cur.localStream) {
      if (!localBox) {
        localBox = doc.createElement('div');
        localBox.id = 'local-pip-box';
        localBox.style.cssText =
          'position:absolute;bottom:64px;right:14px;width:74px;aspect-ratio:3/4;border-radius:10px;overflow:hidden;border:1.5px solid rgba(255,255,255,0.4);background:#020617;box-shadow:0 6px 20px rgba(0,0,0,0.45);z-index:10;';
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
        localBox.style.width = '112px';
        localBox.style.aspectRatio = '16/9';
        lv.style.transform = 'none';
      } else {
        localBox.style.width = '74px';
        localBox.style.aspectRatio = '3/4';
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
      doc.body.innerHTML = '';
      doc.body.style.cssText =
        'margin:0;padding:0;background:#0f172a;color:#fff;font-family:system-ui,-apple-system,sans-serif;height:100vh;width:100vw;display:flex;flex-direction:column;overflow:hidden;user-select:none;';

      const header = doc.createElement('div');
      header.style.cssText =
        'padding:10px 12px;background:#020617;border-bottom:1px solid #1e293b;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;';

      const leftMeta = doc.createElement('div');
      leftMeta.style.cssText = 'min-width:0;display:flex;align-items:center;gap:8px;';
      const dot = doc.createElement('span');
      dot.style.cssText =
        'width:8px;height:8px;border-radius:999px;background:#34d399;flex-shrink:0;';
      const titleEl = doc.createElement('div');
      titleEl.style.cssText =
        'font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      leftMeta.appendChild(dot);
      leftMeta.appendChild(titleEl);

      const timerEl = doc.createElement('span');
      timerEl.style.cssText =
        'font-size:11px;font-family:ui-monospace,monospace;color:#94a3b8;flex-shrink:0;';
      header.appendChild(leftMeta);
      header.appendChild(timerEl);

      const stageEl = doc.createElement('div');
      stageEl.style.cssText = 'flex:1;min-height:0;padding:8px;position:relative;overflow:hidden;';

      const footer = doc.createElement('div');
      footer.style.cssText =
        'padding:10px 12px;background:#020617;border-top:1px solid #1e293b;display:flex;align-items:center;justify-content:center;gap:8px;flex-shrink:0;';

      const makeBtn = (label: string, onClick: () => void, danger = false) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.style.cssText = danger
          ? 'height:34px;padding:0 14px;border-radius:999px;border:none;background:#e11d48;color:#fff;font-size:12px;font-weight:600;cursor:pointer;'
          : 'height:34px;padding:0 11px;border-radius:999px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-size:11px;font-weight:600;cursor:pointer;';
        b.onclick = onClick;
        return b;
      };

      const muteBtn = makeBtn('Mic Aktif', () => latestOptsRef.current.onToggleMute());
      const videoBtn = makeBtn('Kamera', () => latestOptsRef.current.onToggleVideo());
      const hangupBtn = makeBtn('Tutup', () => latestOptsRef.current.onHangup(), true);

      footer.appendChild(muteBtn);
      footer.appendChild(videoBtn);
      footer.appendChild(hangupBtn);

      doc.body.appendChild(header);
      doc.body.appendChild(stageEl);
      doc.body.appendChild(footer);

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
        const pipWin = (await docPip.requestWindow({
          width: PORTRAIT_PIP_W,
          height: PORTRAIT_PIP_H,
        })) as Window;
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
        vid &&
        vid.readyState >= 1 &&
        vid.videoHeight >= vid.videoWidth;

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
        wakeLockRef.current = await (navigator as any).wakeLock.request('screen');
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

  // Cleanup PiP when call ends
  useEffect(() => {
    if (!opts.active) {
      void exitPip();
    }
  }, [opts.active, exitPip]);

  return {
    isPipSupported,
    isInPip,
    togglePip,
    enterPip,
    exitPip,
  };
}
