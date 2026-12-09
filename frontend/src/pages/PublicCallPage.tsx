import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneOff,
  PictureInPicture2,
  RefreshCw,
  Star,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import api from '../services/api';
import { extractCallTokenFromLocation, getApiBaseUrl } from '../services/paths';
import type { CallSignalPayload, PublicCallInfo } from '../types';
import {
  shouldMirrorLocalPreview,
  WebRtcCallEngine,
  WebRtcConnectionState,
} from '../features/calling/webrtcEngine';
import { MultiPeerWebRtcEngine, RemotePeerState } from '../features/calling/multiPeerEngine';
import { GroupAudioStreams, GroupPeerStage } from '../features/calling/GroupPeerStage';
import { useCallBackgroundSupport } from '../features/calling/pipManager';

const GUEST_NAME_STORAGE_KEY = 'reneo_call_guest_name';

function getOrCreateGuestParticipantId(token: string): string {
  const key = `reneo_call_pid_${token}`;
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    const generated = `guest_${Math.random().toString(36).slice(2, 10)}`;
    window.sessionStorage.setItem(key, generated);
    return generated;
  } catch {
    return `guest_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getTrackDimensions(stream: MediaStream | null): { w: number; h: number } {
  const track = stream?.getVideoTracks()?.[0];
  const s = track?.getSettings?.();
  return {
    w: typeof s?.width === 'number' ? s.width : 0,
    h: typeof s?.height === 'number' ? s.height : 0,
  };
}

export const PublicCallPage: React.FC = () => {
  const token =
    typeof window !== 'undefined'
      ? extractCallTokenFromLocation(window.location.pathname, window.location.search)
      : '';

  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState<PublicCallInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [phase, setPhase] = useState<'prejoin' | 'connecting' | 'active' | 'ended'>('prejoin');
  const [connectionState, setConnectionState] = useState<WebRtcConnectionState>('idle');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remotePeers, setRemotePeers] = useState<RemotePeerState[]>([]);
  const [guestName, setGuestName] = useState(() => {
    try {
      return typeof window !== 'undefined'
        ? window.localStorage.getItem(GUEST_NAME_STORAGE_KEY) || ''
        : '';
    } catch {
      return '';
    }
  });
  const [participantId, setParticipantId] = useState<string>('');
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOn, setIsVideoOn] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isSwapped, setIsSwapped] = useState(false);
  const [remoteVideoSize, setRemoteVideoSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [localVideoSize, setLocalVideoSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [elapsedSec, setElapsedSec] = useState(0);
  const [joining, setJoining] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [wasDeclined, setWasDeclined] = useState(false);
  const [wasConnected, setWasConnected] = useState(false);
  const [rating, setRating] = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [criteriaScores, setCriteriaScores] = useState<Record<string, number>>({});
  const [hoverScores, setHoverScores] = useState<Record<string, number>>({});
  const [comment, setComment] = useState('');
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const engineRef = useRef<WebRtcCallEngine | null>(null);
  const groupEngineRef = useRef<MultiPeerWebRtcEngine | null>(null);
  const participantIdRef = useRef<string>('');
  const eventSourceRef = useRef<EventSource | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);

  const canShareScreen =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');

  const cleanup = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (engineRef.current) {
      engineRef.current.destroy();
      engineRef.current = null;
    }
    if (groupEngineRef.current) {
      groupEngineRef.current.destroy();
      groupEngineRef.current = null;
    }
    setLocalStream(null);
    setRemoteStream(null);
    setRemotePeers([]);
    setIsScreenSharing(false);
  }, []);

  useEffect(() => {
    if (!token) {
      setError('Tautan panggilan tidak valid atau tidak lengkap.');
      setLoading(false);
      return;
    }

    api
      .getPublicCallInfo(token)
      .then((data) => {
        setInfo(data);
        if (typeof document !== 'undefined') {
          document.title = `${data.mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara'} - ${data.brandName}`;
        }
        if (data.expired || data.status === 'ENDED' || data.status === 'REJECTED' || data.status === 'MISSED') {
          setPhase('ended');
        }
      })
      .catch((err: any) => {
        setError(
          err?.response?.data?.error ||
            'Ruang panggilan tidak ditemukan atau tautan sudah kedaluwarsa.'
        );
      })
      .finally(() => setLoading(false));

    return () => {
      cleanup();
    };
  }, [token, cleanup]);

  const isGroup = Boolean(info?.isGroup);
  const activeGroupVideoStream = isGroup
    ? remotePeers.find((p) =>
        p.stream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
      )?.stream || null
    : null;
  const effectiveRemoteStream = isGroup ? activeGroupVideoStream : remoteStream;

  useEffect(() => {
    setRemoteVideoSize(getTrackDimensions(effectiveRemoteStream));
    if (!isGroup && remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream || null;
      if (remoteStream) void remoteAudioRef.current.play().catch(() => {});
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = effectiveRemoteStream || null;
      if (effectiveRemoteStream) void remoteVideoRef.current.play().catch(() => {});
    }
  }, [isGroup, effectiveRemoteStream, remoteStream, phase, isSwapped]);

  useEffect(() => {
    setLocalVideoSize(getTrackDimensions(localStream));
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream || null;
      if (localStream) void localVideoRef.current.play().catch(() => {});
    }
  }, [localStream, isVideoOn, isScreenSharing, phase, isSwapped]);

  useEffect(() => {
    if (connectionState !== 'connected') return;
    setPhase('active');
    setWasConnected(true);
    const started = Date.now();
    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [connectionState]);

  useEffect(() => {
    if (!actionNotice) return;
    const t = setTimeout(() => setActionNotice(null), 5000);
    return () => clearTimeout(t);
  }, [actionNotice]);

  const handleJoin = async () => {
    if (!token || !info || joining) return;
    setJoining(true);
    setError(null);
    try {
      const cleanName = guestName.trim();
      if (cleanName) {
        try {
          window.localStorage.setItem(GUEST_NAME_STORAGE_KEY, cleanName);
        } catch {
          // Ignore storage error
        }
      }

      const pid = info.isGroup ? getOrCreateGuestParticipantId(token) : 'guest';
      setParticipantId(pid);
      participantIdRef.current = pid;

      const joined = await api.joinPublicCall(
        token,
        info.isGroup
          ? { participantId: pid, displayName: cleanName || undefined }
          : undefined
      );
      setPhase('connecting');

      const apiBase = getApiBaseUrl(window.location.pathname);

      if (info.isGroup || joined.isGroup) {
        const groupEngine = new MultiPeerWebRtcEngine(
          joined.iceServers || info.iceServers || [],
          joined.participantId || pid,
          {
            onLocalStream: (s) => {
              setLocalStream(s);
              setIsVideoOn(
                groupEngineRef.current
                  ? groupEngineRef.current.getState().isVideoOn
                  : Boolean(s && s.getVideoTracks().some((t) => t.enabled))
              );
            },
            onRemotePeersChange: (peers) => setRemotePeers(peers),
            onConnectionStateChange: (st) => setConnectionState(st),
            onScreenShareChange: (sharing) => setIsScreenSharing(sharing),
            onIceWarning: (msg) => {
              if (msg) setActionNotice(msg);
            },
            relayAuth: {
              guestToken: token,
              participantId: joined.participantId || pid,
            },
            onSignalOut: async (signal) => {
              try {
                await api.sendGuestCallSignal(token, signal);
              } catch {
                // Ignore transient signal error
              }
            },
          }
        );
        groupEngineRef.current = groupEngine;

        const es = new EventSource(
          `${apiBase}/public/calls/${encodeURIComponent(token)}/events?participantId=${encodeURIComponent(
            joined.participantId || pid
          )}`
        );
        eventSourceRef.current = es;

        es.addEventListener('signal', (evt: MessageEvent) => {
          try {
            const sig = JSON.parse(evt.data || '{}') as CallSignalPayload;
            if (sig.kind === 'status') {
              if (sig.status === 'ENDED' || sig.status === 'REJECTED' || sig.status === 'MISSED') {
                cleanup();
                setPhase('ended');
              }
              return;
            }
            void groupEngine.handleIncomingSignal(sig);
          } catch {
            // Ignore malformed event
          }
        });

        await groupEngine.acquireLocalMedia({
          video: joined.mediaType === 'VIDEO',
          mediaType: joined.mediaType,
        });
        await groupEngine.connectToExistingPeers(joined.participants || [], joined.mediaType);

        for (const sig of joined.bufferedSignals || []) {
          if (sig.kind !== 'status') {
            await groupEngine.handleIncomingSignal(sig);
          }
        }
        return;
      }

      const engine = new WebRtcCallEngine(joined.iceServers || info.iceServers || [], {
        onLocalStream: (s) => {
          setLocalStream(s);
          setIsVideoOn(
            engineRef.current
              ? engineRef.current.getState().isVideoOn
              : Boolean(s && s.getVideoTracks().some((t) => t.enabled))
          );
        },
        onRemoteStream: (s) => setRemoteStream(s),
        onConnectionStateChange: (st) => setConnectionState(st),
        onScreenShareChange: (sharing) => setIsScreenSharing(sharing),
        onIceWarning: (msg) => {
          if (msg) setActionNotice(msg);
        },
        relayAuth: {
          guestToken: token,
          participantId: 'guest',
        },
        onSignalOut: async (signal) => {
          try {
            await api.sendGuestCallSignal(token, signal);
          } catch {
            // Ignore transient signal error
          }
        },
      });
      engineRef.current = engine;

      const es = new EventSource(`${apiBase}/public/calls/${encodeURIComponent(token)}/events`);
      eventSourceRef.current = es;

      es.addEventListener('signal', (evt: MessageEvent) => {
        try {
          const sig = JSON.parse(evt.data || '{}') as CallSignalPayload;
          if (sig.kind === 'status') {
            if (sig.status === 'ENDED' || sig.status === 'REJECTED' || sig.status === 'MISSED') {
              cleanup();
              setPhase('ended');
            }
            return;
          }
          if (sig.kind === 'rejoin') {
            void engine.restartPeerAsInitiator(sig.mediaType || joined.mediaType).catch(() => {});
            return;
          }
          void engine.handleIncomingSignal(sig);
        } catch {
          // Ignore malformed event
        }
      });

      await engine.startRoomAsInitiator(joined.mediaType);

      for (const sig of joined.bufferedSignals || []) {
        if (sig.kind !== 'status') {
          await engine.handleIncomingSignal(sig);
        }
      }
    } catch (err: any) {
      cleanup();
      setPhase('prejoin');
      setError(
        err?.response?.data?.error ||
          err?.message ||
          'Gagal bergabung ke ruang panggilan. Periksa izin mikrofon/kamera Anda.'
      );
    } finally {
      setJoining(false);
    }
  };

  useEffect(() => {
    if (!token || !info?.isGroup || (phase !== 'connecting' && phase !== 'active')) return;
    const onPageHide = () => {
      const pid = participantIdRef.current || participantId;
      if (!pid || typeof navigator.sendBeacon !== 'function') return;
      const apiBase = getApiBaseUrl(window.location.pathname);
      navigator.sendBeacon(
        `${apiBase}/public/calls/${encodeURIComponent(token)}/leave`,
        JSON.stringify({ participantId: pid })
      );
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [token, info?.isGroup, phase, participantId]);

  const handleLeave = useCallback(async () => {
    const pid = participantIdRef.current || participantId;
    cleanup();
    setPhase('ended');
    if (token) {
      await api.leavePublicCall(token, info?.isGroup ? pid : undefined).catch(() => {});
    }
  }, [cleanup, token, info?.isGroup, participantId]);

  const handleDecline = useCallback(async () => {
    if (!token || declining) return;
    setDeclining(true);
    try {
      await api.rejectPublicCall(token);
      setWasDeclined(true);
      setPhase('ended');
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Gagal menolak panggilan.');
    } finally {
      setDeclining(false);
    }
  }, [token, declining]);

  const callSurvey = info?.callSurvey;
  const callCriteria = callSurvey?.criteria || [];
  const callScaleLabels = callSurvey?.scaleLabels || {};
  const filledCriteriaScores = callCriteria
    .map((c) => criteriaScores[c.key])
    .filter((v): v is number => typeof v === 'number' && v >= 1 && v <= 5);
  const liveAverage =
    filledCriteriaScores.length > 0
      ? Math.round(
          (filledCriteriaScores.reduce((a, b) => a + b, 0) / filledCriteriaScores.length) * 10
        ) / 10
      : 0;
  const hasRequiredCriteria = callCriteria
    .filter((c) => c.required)
    .every((c) => typeof criteriaScores[c.key] === 'number' && criteriaScores[c.key] >= 1);
  const effectiveScore = callCriteria.length > 0 ? liveAverage : rating;
  const requiresComment = Boolean(
    callSurvey?.requireFeedbackOnLow &&
      effectiveScore > 0 &&
      effectiveScore <= 2 &&
      !comment.trim()
  );
  const canSubmitFeedback =
    callCriteria.length > 0
      ? filledCriteriaScores.length > 0 && hasRequiredCriteria && !requiresComment
      : rating >= 1 && !requiresComment;

  const handleSendFeedback = async () => {
    if (!token || !canSubmitFeedback || sendingFeedback) return;
    setSendingFeedback(true);
    setFeedbackError(null);
    try {
      await api.submitPublicCallFeedback(token, {
        criteriaScores: callCriteria.length > 0 ? criteriaScores : undefined,
        rating: effectiveScore > 0 ? Math.round(effectiveScore) : rating,
        comment: comment.trim() || undefined,
      });
      setFeedbackSent(true);
    } catch (err: any) {
      setFeedbackError(
        err?.response?.data?.error || 'Penilaian belum terkirim. Periksa koneksi internet lalu coba lagi.'
      );
    } finally {
      setSendingFeedback(false);
    }
  };

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      const targetEngine = groupEngineRef.current || engineRef.current;
      targetEngine?.setMuted(next);
      return next;
    });
  }, []);

  const toggleVideo = useCallback(async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    const next = await targetEngine.setVideoEnabled(!isVideoOn);
    setIsVideoOn(next);
  }, [isVideoOn]);

  const toggleScreenShare = useCallback(async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    if (!canShareScreen) {
      setActionNotice(
        'Browser ponsel belum mendukung rekam layar (batasan Chrome/Safari seluler). Gunakan browser PC/Laptop untuk berbagi layar, atau nyalakan kamera belakang untuk menyorot layar.'
      );
      return;
    }
    try {
      const next = await targetEngine.setScreenShare(!isScreenSharing);
      setIsScreenSharing(next);
    } catch (err: any) {
      if (err?.name === 'NotAllowedError') {
        setActionNotice('Berbagi layar dibatalkan.');
      } else {
        setActionNotice(
          err?.message || 'Perangkat atau browser Anda belum mendukung berbagi layar.'
        );
      }
    }
  }, [canShareScreen, isScreenSharing]);

  const switchCamera = async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    try {
      await targetEngine.switchCamera();
    } catch (err: any) {
      setActionNotice(err?.message || 'Tidak dapat mengganti kamera pada perangkat ini.');
    }
  };

  const hasRemoteVideo = Boolean(
    effectiveRemoteStream &&
      effectiveRemoteStream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
  );
  const isCallInProgress = phase === 'connecting' || phase === 'active';
  const timerLabel =
    connectionState === 'connected' ? formatTimer(elapsedSec) : 'Menghubungkan...';

  const { isPipSupported, isInPip, togglePip } = useCallBackgroundSupport({
    active: isCallInProgress,
    title: isGroup ? info?.contactName || 'Panggilan Grup' : info?.agentName || 'Tim Layanan',
    subtitle: info?.brandName || 'Layanan Pelanggan',
    timerText: timerLabel,
    remoteVideoEl: remoteVideoRef.current,
    localStream,
    remoteStream: effectiveRemoteStream,
    remotePeers,
    isGroup,
    hasRemoteVideo,
    isMuted,
    isVideoOn,
    isScreenSharing,
    onToggleMute: toggleMute,
    onToggleVideo: () => void toggleVideo(),
    onHangup: () => void handleLeave(),
  });

  const handleTogglePip = async () => {
    const ok = await togglePip();
    if (!ok && !isInPip) {
      setActionNotice('Mode jendela mengambang belum didukung di browser ini.');
    }
  };

  if (loading) {
    return (
      <div className="fixed inset-0 h-[100dvh] w-full bg-slate-950 text-slate-200 flex items-center justify-center p-4 font-sans overflow-hidden">
        <p className="text-sm text-slate-300">Menyiapkan ruang panggilan...</p>
      </div>
    );
  }

  if (error && !info) {
    return (
      <div className="min-h-[100dvh] bg-slate-50 text-slate-900 flex items-center justify-center p-4 font-sans">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 text-center space-y-3">
          <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 mx-auto flex items-center justify-center">
            <AlertCircle className="w-6 h-6" />
          </div>
          <h1 className="text-base font-semibold text-slate-900">Tautan Panggilan Tidak Tersedia</h1>
          <p className="text-sm text-slate-600 leading-relaxed">{error}</p>
        </div>
      </div>
    );
  }

  if (phase === 'ended') {
    const canRate =
      (wasConnected || Boolean(info?.answered)) &&
      !info?.feedbackSubmitted &&
      !info?.excludedFromMetrics;
    const ratingLabels = ['', 'Sangat kurang', 'Kurang', 'Cukup', 'Baik', 'Sangat baik'];
    const shownRating = hoverRating || rating;

    return (
      <div className="min-h-[100dvh] bg-slate-950 text-white flex items-center justify-center p-4 font-sans overflow-y-auto">
        <div className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4">
          <div className="text-center space-y-2">
            <div className="w-12 h-12 rounded-full bg-slate-800 text-slate-300 mx-auto flex items-center justify-center">
              <PhoneOff className="w-6 h-6" />
            </div>
            <h1 className="text-base font-semibold">
              {wasDeclined ? 'Panggilan Ditolak' : 'Panggilan Berakhir'}
            </h1>
            <p className="text-sm text-slate-400">
              {wasDeclined
                ? `Anda telah menolak panggilan dari ${info?.brandName || 'layanan kami'}.`
                : `Terima kasih telah menghubungi ${info?.brandName || 'layanan kami'}.`}
              {!wasDeclined && elapsedSec > 0 ? ` Durasi panggilan ${formatTimer(elapsedSec)}.` : ''}
            </p>
          </div>

          {canRate && !feedbackSent && (
            <div className="space-y-3 border-t border-slate-800 pt-4">
              <p className="text-sm font-medium text-white text-center">
                {callSurvey?.greetingText || 'Bagaimana pengalaman Anda dalam panggilan ini?'}
              </p>

              {callCriteria.length > 0 ? (
                <div className="space-y-3">
                  {callCriteria.map((crit) => {
                    const currentVal = criteriaScores[crit.key] || 0;
                    const hoveredVal = hoverScores[crit.key] || 0;
                    const shownVal = hoveredVal || currentVal;
                    const scaleLabel =
                      shownVal > 0 ? callScaleLabels[String(shownVal)] || ratingLabels[shownVal] : '';
                    return (
                      <div
                        key={crit.key}
                        className="rounded-lg bg-slate-950/70 border border-slate-800 p-3 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="text-xs font-semibold text-white">
                              {crit.label}
                              {crit.required && <span className="text-rose-400 ml-1">*</span>}
                            </p>
                            {crit.description && (
                              <p className="text-[11px] text-slate-400 mt-0.5">{crit.description}</p>
                            )}
                          </div>
                          {scaleLabel && (
                            <span className="text-[11px] text-amber-300 font-medium shrink-0">
                              {scaleLabel}
                            </span>
                          )}
                        </div>
                        <div
                          className="flex items-center justify-center gap-1"
                          role="radiogroup"
                          aria-label={crit.label}
                        >
                          {[1, 2, 3, 4, 5].map((n) => (
                            <button
                              key={n}
                              type="button"
                              role="radio"
                              aria-checked={currentVal === n}
                              aria-label={`${crit.label} ${n} bintang`}
                              onMouseEnter={() =>
                                setHoverScores((prev) => ({ ...prev, [crit.key]: n }))
                              }
                              onMouseLeave={() =>
                                setHoverScores((prev) => ({ ...prev, [crit.key]: 0 }))
                              }
                              onClick={() =>
                                setCriteriaScores((prev) => ({ ...prev, [crit.key]: n }))
                              }
                              className="h-10 w-10 inline-flex items-center justify-center rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <Star
                                className={`w-6 h-6 ${
                                  n <= shownVal ? 'fill-amber-400 text-amber-400' : 'text-slate-600'
                                }`}
                              />
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                  {liveAverage > 0 && (
                    <p className="text-xs text-center text-slate-300">
                      Rata-rata penilaian: <span className="font-semibold text-amber-300">{liveAverage} / 5</span>
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <div
                    className="flex items-center justify-center gap-1.5"
                    role="radiogroup"
                    aria-label="Nilai pengalaman panggilan"
                  >
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={rating === n}
                        aria-label={`${n} bintang`}
                        onMouseEnter={() => setHoverRating(n)}
                        onMouseLeave={() => setHoverRating(0)}
                        onClick={() => setRating(n)}
                        className="h-11 w-11 inline-flex items-center justify-center rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
                      >
                        <Star
                          className={`w-7 h-7 ${
                            n <= shownRating
                              ? 'fill-amber-400 text-amber-400'
                              : 'text-slate-600'
                          }`}
                        />
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-center text-slate-400 h-4">
                    {shownRating > 0 ? ratingLabels[shownRating] : ''}
                  </p>
                </>
              )}

              <div>
                <textarea
                  rows={3}
                  maxLength={500}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder={
                    callSurvey?.feedbackPlaceholder ||
                    'Ceritakan pengalaman Anda (opsional)'
                  }
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 text-sm text-white placeholder:text-slate-500 p-3 focus:outline-none focus:border-emerald-500"
                />
                {requiresComment && (
                  <p className="text-[11px] text-amber-300 mt-1">
                    Mohon tuliskan alasan penilaian Anda agar kami dapat memperbaikinya.
                  </p>
                )}
              </div>
              {feedbackError && (
                <p className="text-xs text-rose-300">{feedbackError}</p>
              )}
              <button
                type="button"
                disabled={!canSubmitFeedback || sendingFeedback}
                onClick={() => void handleSendFeedback()}
                className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                {sendingFeedback
                  ? 'Mengirim...'
                  : callSurvey?.submitButtonText || 'Kirim Penilaian'}
              </button>
            </div>
          )}

          {feedbackSent && (
            <div className="text-center border-t border-slate-800 pt-4 space-y-1">
              <p className="text-sm font-medium text-emerald-300">
                {callSurvey?.thankYouTitle || 'Terima kasih, penilaian Anda sudah kami terima.'}
              </p>
              {callSurvey?.thankYouMessage && (
                <p className="text-xs text-slate-400">{callSurvey.thankYouMessage}</p>
              )}
            </div>
          )}

          <p className="text-xs text-center text-slate-500">
            Anda dapat menutup halaman ini dengan aman.
          </p>
        </div>
      </div>
    );
  }

  if (phase === 'prejoin' && info) {
    const isVideo = info.mediaType === 'VIDEO';
    return (
      <div className="fixed inset-0 h-[100dvh] w-full bg-slate-950 text-white flex items-center justify-center p-4 font-sans overflow-y-auto">
        <div className="max-w-sm w-full bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-5 my-auto">
          <div className="text-center space-y-2">
            <div className="w-14 h-14 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 mx-auto flex items-center justify-center">
              {info.isGroup ? (
                <Users className="w-7 h-7" />
              ) : isVideo ? (
                <Video className="w-7 h-7" />
              ) : (
                <Phone className="w-7 h-7" />
              )}
            </div>
            <p className="text-xs font-medium text-emerald-400 uppercase tracking-wide">
              {info.brandName}
            </p>
            <h1 className="text-lg font-semibold text-white">
              {info.isGroup
                ? isVideo
                  ? `Video Call Grup: ${info.contactName}`
                  : `Panggilan Grup: ${info.contactName}`
                : isVideo
                ? 'Video Call dengan Tim Layanan'
                : 'Panggilan Suara dengan Tim Layanan'}
            </h1>
            <p className="text-sm text-slate-400">
              {info.isGroup ? (
                <>
                  Anda diundang untuk bergabung bersama{' '}
                  <span className="text-slate-200 font-medium">{info.agentName}</span>
                  {info.participantCount && info.participantCount > 1
                    ? ` dan ${info.participantCount - 1} peserta lainnya.`
                    : ' dan anggota grup lainnya.'}
                </>
              ) : (
                <>
                  Halo {info.contactName}, tekan tombol di bawah untuk langsung terhubung dengan{' '}
                  <span className="text-slate-200 font-medium">{info.agentName}</span>.
                </>
              )}
            </p>
          </div>

          {info.isGroup && (
            <div className="space-y-1.5 text-left">
              <label
                htmlFor="guest-display-name"
                className="block text-xs font-medium text-slate-300"
              >
                Nama Anda di Panggilan
              </label>
              <input
                id="guest-display-name"
                type="text"
                maxLength={60}
                value={guestName}
                onChange={(e) => setGuestName(e.target.value)}
                placeholder="Contoh: Budi Santoso"
                className="w-full h-11 rounded-xl bg-slate-950 border border-slate-700 px-3.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg bg-rose-950/60 border border-rose-800 px-3 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          <div className="space-y-2.5">
            <button
              type="button"
              disabled={joining || declining}
              onClick={() => void handleJoin()}
              className="w-full h-12 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
            >
              {isVideo ? <Video className="w-5 h-5" /> : <Phone className="w-5 h-5" />}
              <span>{joining ? 'Menghubungkan...' : 'Gabung Panggilan'}</span>
            </button>

            {!info.isGroup && (
              <button
                type="button"
                disabled={joining || declining}
                onClick={() => void handleDecline()}
                className="w-full h-11 rounded-xl bg-slate-800 hover:bg-rose-600/20 border border-slate-700 hover:border-rose-500/50 text-rose-300 text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                <PhoneOff className="w-4 h-4" />
                <span>{declining ? 'Menolak...' : 'Tolak Panggilan'}</span>
              </button>
            )}
          </div>

          <p className="text-xs text-center text-slate-400 leading-relaxed">
            Pastikan Anda mengizinkan akses {isVideo ? 'mikrofon dan kamera' : 'mikrofon'} saat diminta oleh browser.
          </p>
        </div>
      </div>
    );
  }

  const mirrorLocal = shouldMirrorLocalPreview(localStream, isScreenSharing);
  const hasLocalVideo = Boolean((isVideoOn || isScreenSharing) && localStream);
  const effectiveSwapped = isSwapped && hasLocalVideo;
  const remoteIsWide =
    remoteVideoSize.w > 0 && remoteVideoSize.h > 0
      ? remoteVideoSize.w > remoteVideoSize.h * 1.45
      : false;
  const localIsWideDesktop =
    isScreenSharing ||
    (localVideoSize.w > 0 && localVideoSize.h > 0
      ? localVideoSize.w > localVideoSize.h * 1.4
      : false);

  return (
    <div className="fixed inset-0 bg-slate-950 text-white flex flex-col font-sans overflow-hidden overscroll-none select-none">
      {isGroup ? (
        <GroupAudioStreams peers={remotePeers} />
      ) : (
        <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />
      )}

      {/* Compact Top Header */}
      <div className="px-4 py-2.5 bg-slate-900/95 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-white truncate">
              {isGroup ? info?.contactName || info?.brandName || 'Panggilan Grup' : info?.brandName || 'Layanan Pelanggan'}
            </p>
            {isGroup && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] font-medium text-indigo-300 shrink-0">
                <Users className="w-3 h-3" />
                <span>{remotePeers.length + 1}</span>
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 truncate">
            {connectionState === 'connected'
              ? isGroup
                ? `${info?.brandName || 'Layanan'} • ${formatTimer(elapsedSec)}`
                : `${info?.agentName || 'CS'} • ${formatTimer(elapsedSec)}`
              : isGroup
              ? 'Menghubungkan ke peserta grup...'
              : 'Menunggu petugas terhubung...'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isPipSupported && (
            <button
              type="button"
              onClick={() => void handleTogglePip()}
              title="Jendela mengambang saat keluar browser"
              aria-label="Jendela mengambang"
              className={`h-8 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border transition-colors ${
                isInPip
                  ? 'bg-indigo-600 border-indigo-500 text-white'
                  : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
              }`}
            >
              <PictureInPicture2 className="w-4 h-4" />
              <span className="hidden sm:inline">Pop-out</span>
            </button>
          )}
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              connectionState === 'connected' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
            }`}
          />
        </div>
      </div>

      {/* Zero-Scroll Main Stage (tap small PiP preview to swap main/PiP positions) */}
      <div className="relative flex-1 min-h-0 bg-slate-950 flex items-center justify-center overflow-hidden">
        {isGroup && !effectiveSwapped ? (
          <GroupPeerStage
            peers={remotePeers}
            groupName={info?.contactName || 'Panggilan Grup'}
            statusText={connectionState === 'connected' ? formatTimer(elapsedSec) : 'Menunggu peserta lain...'}
            connectionState={connectionState}
            waitingHint="Anda sudah terhubung. Menunggu peserta grup lain bergabung..."
          />
        ) : (
          <>
            {/* Remote Video: Main stage by default, or tappable corner PiP when swapped */}
            <div
              role={effectiveSwapped ? 'button' : undefined}
              tabIndex={effectiveSwapped ? 0 : undefined}
              aria-label={effectiveSwapped ? 'Perbesar tampilan video lawan bicara' : undefined}
              onClick={effectiveSwapped ? () => setIsSwapped(false) : undefined}
              onKeyDown={
                effectiveSwapped
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setIsSwapped(false);
                      }
                    }
                  : undefined
              }
              className={
                effectiveSwapped
                  ? `absolute bottom-3 right-3 z-20 ${
                      remoteIsWide ? 'w-36 sm:w-44 aspect-video' : 'w-24 sm:w-28 aspect-[3/4]'
                    } rounded-xl overflow-hidden border border-white/25 bg-slate-900 shadow-lg cursor-pointer flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400`
                  : hasRemoteVideo
                  ? 'w-full h-full flex items-center justify-center'
                  : 'hidden'
              }
            >
              <video
                ref={remoteVideoRef}
                autoPlay
                muted
                playsInline
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setRemoteVideoSize({ w: v.videoWidth, h: v.videoHeight });
                  }
                }}
                onResize={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setRemoteVideoSize({ w: v.videoWidth, h: v.videoHeight });
                  }
                }}
                className={
                  effectiveSwapped
                    ? `w-full h-full object-cover ${hasRemoteVideo ? 'block' : 'hidden'}`
                    : `w-full h-full sm:w-auto sm:h-auto sm:max-w-full sm:max-h-full ${
                        remoteVideoSize.w > remoteVideoSize.h * 1.45 ? 'object-contain' : 'object-cover sm:object-contain'
                      } ${hasRemoteVideo ? 'block' : 'hidden'}`
                }
              />
              {effectiveSwapped && !hasRemoteVideo && (
                <span className="text-xs font-semibold text-white">
                  {(info?.agentName || 'CS').slice(0, 2).toUpperCase()}
                </span>
              )}
              {effectiveSwapped && (
                <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/65 text-[10px] font-medium text-white truncate max-w-[88%]">
                  {isGroup ? `${remotePeers.length} Peserta` : info?.agentName || 'CS'}
                </span>
              )}
            </div>

            {!effectiveSwapped && !hasRemoteVideo && (
              <div className="flex flex-col items-center gap-3 text-center px-6">
                <div className="w-20 h-20 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-2xl font-bold text-slate-200">
                  {(info?.agentName || 'CS').slice(0, 2).toUpperCase()}
                </div>
                <div>
                  <p className="text-base font-semibold text-white">{info?.agentName || 'Tim Layanan'}</p>
                  <p className="text-sm text-slate-400 mt-1">
                    {connectionState === 'connected'
                      ? formatTimer(elapsedSec)
                      : 'Menghubungkan ke petugas kami...'}
                  </p>
                </div>
              </div>
            )}
          </>
        )}

        {actionNotice && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-[90%] px-3 py-1.5 rounded-lg bg-slate-900/90 border border-slate-700 text-xs text-slate-100 text-center">
            {actionNotice}
          </div>
        )}

        {/* Local Video: Tappable corner PiP by default, or Main stage when swapped */}
        {hasLocalVideo && (
          <div
            role={!effectiveSwapped ? 'button' : undefined}
            tabIndex={!effectiveSwapped ? 0 : undefined}
            aria-label={!effectiveSwapped ? 'Perbesar tampilan kamera Anda' : undefined}
            onClick={!effectiveSwapped ? () => setIsSwapped(true) : undefined}
            onKeyDown={
              !effectiveSwapped
                ? (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setIsSwapped(true);
                    }
                  }
                : undefined
            }
            className={
              effectiveSwapped
                ? 'w-full h-full flex items-center justify-center relative'
                : `absolute bottom-3 right-3 z-20 ${
                    isScreenSharing ? 'w-36 aspect-video' : 'w-24 aspect-[3/4]'
                  } ${
                    localIsWideDesktop ? 'sm:w-44 sm:aspect-video' : 'sm:w-28 sm:aspect-[3/4]'
                  } rounded-xl overflow-hidden border border-white/25 bg-slate-900 shadow-lg cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400`
            }
          >
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setLocalVideoSize({ w: v.videoWidth, h: v.videoHeight });
                }
              }}
              onResize={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setLocalVideoSize({ w: v.videoWidth, h: v.videoHeight });
                }
              }}
              className={
                effectiveSwapped
                  ? `w-full h-full sm:w-auto sm:h-auto sm:max-w-full sm:max-h-full ${
                      isScreenSharing ? 'object-contain' : 'object-cover sm:object-contain'
                    } ${mirrorLocal ? '-scale-x-100' : ''}`
                  : `w-full h-full object-cover ${mirrorLocal ? '-scale-x-100' : ''}`
              }
            />
            <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/65 text-[10px] font-medium text-white">
              {isScreenSharing ? 'Layar Anda' : 'Anda'}
            </span>
          </div>
        )}
      </div>

      {/* Fixed Bottom Controls (Pinned inside exact visible viewport) */}
      <div className="px-3 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] bg-slate-900 border-t border-slate-800 flex items-center justify-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={toggleMute}
          className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors ${
            isMuted
              ? 'bg-rose-600 text-white'
              : 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-700'
          }`}
          aria-label={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
        >
          {isMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </button>

        <button
          type="button"
          onClick={() => void toggleVideo()}
          className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors ${
            isVideoOn
              ? 'bg-indigo-600 text-white'
              : 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-700'
          }`}
          aria-label={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
        >
          {isVideoOn ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
        </button>

        {isVideoOn && !isScreenSharing && (
          <button
            type="button"
            onClick={() => void switchCamera()}
            className="h-11 w-11 rounded-full bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 inline-flex items-center justify-center"
            aria-label="Balik kamera"
          >
            <RefreshCw className="w-5 h-5" />
          </button>
        )}

        <button
          type="button"
          onClick={() => void toggleScreenShare()}
          className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors ${
            isScreenSharing
              ? 'bg-amber-600 text-white'
              : !canShareScreen
              ? 'bg-slate-800/60 text-slate-400 border border-slate-700/70'
              : 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-700'
          }`}
          aria-label={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
          title={
            !canShareScreen
              ? 'Berbagi layar hanya tersedia di browser PC/Laptop'
              : isScreenSharing
              ? 'Hentikan berbagi layar'
              : 'Bagikan layar'
          }
        >
          <MonitorUp className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => void handleLeave()}
          className="h-11 px-5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold inline-flex items-center gap-1.5"
        >
          <PhoneOff className="w-4 h-4" />
          <span>Tutup</span>
        </button>
      </div>
    </div>
  );
};

export default PublicCallPage;
