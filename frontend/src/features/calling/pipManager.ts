import { useCallback, useEffect, useRef, useState } from 'react';

export interface CallPipOptions {
  active: boolean;
  title: string;
  subtitle: string;
  timerText: string;
  remoteVideoEl: HTMLVideoElement | null;
  hasRemoteVideo: boolean;
  isMuted: boolean;
  isVideoOn: boolean;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onHangup: () => void;
}

export function useCallBackgroundSupport(opts: CallPipOptions) {
  const [isInPip, setIsInPip] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasVideoRef = useRef<HTMLVideoElement | null>(null);
  const canvasTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeLockRef = useRef<any>(null);
  const latestOptsRef = useRef(opts);
  latestOptsRef.current = opts;

  const isPipSupported =
    typeof document !== 'undefined' &&
    Boolean((document as any).pictureInPictureEnabled);

  const drawAudioPipCard = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cur = latestOptsRef.current;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, w, h);

    // Subtle border
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, w - 2, h - 2);

    // Status dot
    ctx.beginPath();
    ctx.arc(28, 30, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#34d399';
    ctx.fill();

    // Subtitle (brand / channel)
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 14px system-ui, -apple-system, sans-serif';
    ctx.fillText(cur.subtitle.slice(0, 32), 42, 35);

    // Avatar circle with initial
    ctx.beginPath();
    ctx.arc(w / 2, h / 2 - 8, 32, 0, Math.PI * 2);
    ctx.fillStyle = '#1e293b';
    ctx.fill();
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 24px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((cur.title || 'P').slice(0, 1).toUpperCase(), w / 2, h / 2 - 7);

    // Caller name
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 17px system-ui, -apple-system, sans-serif';
    ctx.fillText(cur.title.slice(0, 26), w / 2, h - 54);

    // Live timer + mute status
    ctx.fillStyle = cur.isMuted ? '#fda4af' : '#6ee7b7';
    ctx.font = '500 14px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(
      cur.isMuted ? `${cur.timerText}  •  Mikrofon mati` : cur.timerText,
      w / 2,
      h - 28
    );

    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }, []);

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
    canvasRef.current = null;
  }, []);

  const enterPip = useCallback(async (): Promise<boolean> => {
    if (!isPipSupported) return false;
    const cur = latestOptsRef.current;

    try {
      if ((document as any).pictureInPictureElement) {
        return true;
      }

      // 1. Prefer live remote video stream for native PiP
      const vid = cur.remoteVideoEl;
      if (cur.hasRemoteVideo && vid && vid.readyState >= 1 && typeof (vid as any).requestPictureInPicture === 'function') {
        await (vid as any).requestPictureInPicture();
        setIsInPip(true);
        return true;
      }

      // 2. Audio-only fallback: render lightweight call card on canvas -> captureStream -> PiP
      if (!canvasRef.current) {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 225;
        canvasRef.current = canvas;
      }
      drawAudioPipCard();

      if (!canvasVideoRef.current) {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.style.position = 'fixed';
        v.style.width = '1px';
        v.style.height = '1px';
        v.style.opacity = '0';
        v.style.pointerEvents = 'none';
        document.body.appendChild(v);
        canvasVideoRef.current = v;
      }

      const stream = (canvasRef.current as any).captureStream?.(2) as MediaStream | undefined;
      if (!stream) return false;

      canvasVideoRef.current.srcObject = stream;
      await canvasVideoRef.current.play();
      await (canvasVideoRef.current as any).requestPictureInPicture();

      if (!canvasTimerRef.current) {
        canvasTimerRef.current = setInterval(drawAudioPipCard, 1000);
      }
      setIsInPip(true);
      return true;
    } catch {
      stopCanvasPip();
      return false;
    }
  }, [isPipSupported, drawAudioPipCard, stopCanvasPip]);

  const exitPip = useCallback(async () => {
    try {
      if ((document as any).pictureInPictureElement) {
        await (document as any).exitPictureInPicture();
      }
    } catch {
      // ignore
    }
    stopCanvasPip();
    setIsInPip(false);
  }, [stopCanvasPip]);

  const togglePip = useCallback(async () => {
    if (isInPip || (document as any).pictureInPictureElement) {
      await exitPip();
      return false;
    }
    return enterPip();
  }, [isInPip, enterPip, exitPip]);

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
