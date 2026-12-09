import React, { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Disc,
  GripHorizontal,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MonitorUp,
  Phone,
  PhoneOff,
  PictureInPicture2,
  RefreshCw,
  Square,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import type { CallSessionItem } from '../../types';
import type { WebRtcConnectionState } from './webrtcEngine';
import type { RemotePeerState } from './multiPeerEngine';
import { shouldMirrorLocalPreview } from './webrtcEngine';
import { useCallBackgroundSupport } from './pipManager';
import { useToast } from '../../components/ui/ToastProvider';
import { GroupAudioStreams, GroupPeerStage } from './GroupPeerStage';

interface ActiveCallDockProps {
  call: CallSessionItem;
  connectionState: WebRtcConnectionState;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  remotePeers?: RemotePeerState[];
  isMuted: boolean;
  isVideoOn: boolean;
  isScreenSharing: boolean;
  isExpanded: boolean;
  iceWarning?: string | null;
  isRecording?: boolean;
  recordingSec?: number;
  isUploadingRecording?: boolean;
  onToggleRecording?: () => void;
  onToggleExpand: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare: () => void;
  onSwitchCamera: () => void;
  onReconnect?: () => void;
  onEnd: () => void;
}

function getTrackDimensions(stream: MediaStream | null): { w: number; h: number } {
  const track = stream?.getVideoTracks()?.[0];
  const s = track?.getSettings?.();
  return {
    w: typeof s?.width === 'number' ? s.width : 0,
    h: typeof s?.height === 'number' ? s.height : 0,
  };
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const ActiveCallDock: React.FC<ActiveCallDockProps> = ({
  call,
  connectionState,
  localStream,
  remoteStream,
  remotePeers = [],
  isMuted,
  isVideoOn,
  isScreenSharing,
  isExpanded,
  iceWarning,
  isRecording = false,
  recordingSec = 0,
  isUploadingRecording = false,
  onToggleRecording,
  onToggleExpand,
  onToggleMute,
  onToggleVideo,
  onToggleScreenShare,
  onSwitchCamera,
  onReconnect,
  onEnd,
}) => {
  const toast = useToast();
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isSwapped, setIsSwapped] = useState(false);
  const [remoteVideoSize, setRemoteVideoSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [localVideoSize, setLocalVideoSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Draggable offset for the floating mini-dock so it never blocks CRM controls
  const [dockOffset, setDockOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const isGroup = Boolean(call.isGroup);
  const activeGroupVideoStream = isGroup
    ? remotePeers.find((p) =>
        p.stream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
      )?.stream || null
    : null;
  const effectiveRemoteStream = isGroup ? activeGroupVideoStream : remoteStream;

  const hasRemoteVideo = Boolean(
    effectiveRemoteStream &&
      effectiveRemoteStream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
  );
  const hasLocalVideo = Boolean((isVideoOn || isScreenSharing) && localStream);
  const effectiveSwapped = isSwapped && hasLocalVideo;
  const isMetaNative = call.provider === 'META_CLOUD';
  const channelText = isMetaNative ? 'WhatsApp Official' : call.channelLabel;
  const totalParticipants = isGroup ? remotePeers.length + 1 : 2;

  useEffect(() => {
    if (!hasLocalVideo && isSwapped) {
      setIsSwapped(false);
    }
  }, [hasLocalVideo, isSwapped]);

  useEffect(() => {
    setRemoteVideoSize(getTrackDimensions(effectiveRemoteStream));
    if (!isGroup && remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream || null;
      if (remoteStream) {
        void remoteAudioRef.current.play().catch(() => {});
      }
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = effectiveRemoteStream || null;
      if (effectiveRemoteStream) {
        void remoteVideoRef.current.play().catch(() => {});
      }
    }
  }, [isGroup, effectiveRemoteStream, remoteStream, isExpanded, hasRemoteVideo, effectiveSwapped]);

  useEffect(() => {
    setLocalVideoSize(getTrackDimensions(localStream));
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream || null;
      if (localStream) {
        void localVideoRef.current.play().catch(() => {});
      }
    }
  }, [localStream, isExpanded, isVideoOn, isScreenSharing, effectiveSwapped]);

  const remoteIsWide =
    remoteVideoSize.w > 0 && remoteVideoSize.h > 0
      ? remoteVideoSize.w > remoteVideoSize.h * 1.45
      : false;
  const localIsWideDesktop =
    isScreenSharing ||
    (localVideoSize.w > 0 && localVideoSize.h > 0
      ? localVideoSize.w > localVideoSize.h * 1.4
      : false);

  useEffect(() => {
    if (call.status !== 'ACTIVE' && connectionState !== 'connected') {
      setElapsedSec(0);
      return;
    }
    const baseMs = call.answeredAt ? new Date(call.answeredAt).getTime() : Date.now();
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - baseMs) / 1000)));
    };
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [call.status, call.answeredAt, connectionState]);

  const statusText =
    connectionState === 'connected'
      ? formatTimer(elapsedSec)
      : connectionState === 'reconnecting'
      ? 'Menyambung ulang...'
      : connectionState === 'disconnected' || connectionState === 'failed'
      ? 'Terputus • perlu sambung ulang'
      : call.status === 'RINGING' && call.provider === 'WEBRTC_ROOM'
      ? 'Menunggu pelanggan...'
      : call.status === 'RINGING'
      ? 'Berdering...'
      : 'Menghubungkan...';

  const { isPipSupported, isInPip, togglePip } = useCallBackgroundSupport({
    active: true,
    title: call.contactName,
    subtitle: channelText,
    timerText: statusText,
    remoteVideoEl: remoteVideoRef.current,
    localStream,
    remoteStream: effectiveRemoteStream,
    remotePeers,
    isGroup,
    hasRemoteVideo,
    isMuted,
    isVideoOn,
    isScreenSharing,
    onToggleMute,
    onToggleVideo,
    onHangup: onEnd,
  });

  const handleTogglePip = async () => {
    const entered = await togglePip();
    if (!entered && !isInPip) {
      toast.info('Browser belum mengizinkan mode pop-out. Coba lagi setelah panggilan tersambung.');
    }
  };

  const copyGuestLink = async () => {
    if (!call.guestUrl) return;
    try {
      await navigator.clipboard.writeText(call.guestUrl);
      toast.success('Tautan panggilan disalin ke clipboard.');
    } catch {
      toast.error('Gagal menyalin tautan panggilan.');
    }
  };

  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: dockOffset.x,
      origY: dockOffset.y,
    };
  };

  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    const dockW = typeof window !== 'undefined' && window.innerWidth >= 640 ? 220 : 184;
    setDockOffset({
      x: Math.min(12, Math.max(-window.innerWidth + dockW + 16, dragRef.current.origX + dx)),
      y: Math.min(48, Math.max(-window.innerHeight + 220, dragRef.current.origY + dy)),
    });
  };

  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const isConnected = connectionState === 'connected';
  const mirrorLocal = shouldMirrorLocalPreview(localStream, isScreenSharing);

  return (
    <>
      {isGroup ? (
        <GroupAudioStreams peers={remotePeers} />
      ) : (
        <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />
      )}

      {isExpanded ? (
        <div className="fixed inset-0 z-[95] bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-4">
          {/* WhatsApp-style Portrait Call Window */}
          <div className="relative w-full h-full sm:w-[400px] sm:h-[min(88vh,740px)] rounded-none sm:rounded-2xl bg-[#0b141a] text-white border-0 sm:border sm:border-white/15 overflow-hidden shadow-2xl flex flex-col">
            {/* Full-Bleed Portrait Video / Audio Stage */}
            <div className="relative flex-1 min-h-0 bg-[#0b141a] flex items-center justify-center overflow-hidden">
              {isGroup && !effectiveSwapped ? (
                <div className="w-full h-full pt-16 pb-20">
                  <GroupPeerStage
                    peers={remotePeers}
                    groupName={call.contactName}
                    statusText={statusText}
                    connectionState={connectionState}
                    iceWarning={iceWarning}
                    onReconnect={onReconnect}
                    portraitMode
                    waitingHint="Tautan panggilan grup telah terkirim. Menunggu anggota grup bergabung..."
                  />
                </div>
              ) : (
                <>
                  {/* Remote Video: Portrait Full-Bleed Stage, or Rounded Corner PiP When Swapped */}
                  <div
                    onClick={effectiveSwapped ? () => setIsSwapped(false) : undefined}
                    title={effectiveSwapped ? 'Klik untuk menukar tampilan video' : undefined}
                    className={
                      effectiveSwapped
                        ? `absolute bottom-24 right-3.5 z-20 ${
                            remoteIsWide ? 'w-32 aspect-video' : 'w-24 aspect-[3/4]'
                          } rounded-2xl overflow-hidden border border-white/25 bg-slate-950 shadow-xl cursor-pointer hover:border-emerald-400 transition-colors flex items-center justify-center`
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
                          : `w-full h-full ${
                              remoteIsWide ? 'object-contain' : 'object-cover'
                            } bg-[#0b141a] ${hasRemoteVideo ? 'block' : 'hidden'}`
                      }
                    />
                    {effectiveSwapped && !hasRemoteVideo && (
                      <div className="flex flex-col items-center justify-center text-white text-xs font-semibold">
                        {(call.contactName || 'P').slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    {effectiveSwapped && (
                      <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/65 text-[10px] font-medium text-white truncate max-w-[85%]">
                        {isGroup ? `${remotePeers.length} Peserta` : call.contactName}
                      </span>
                    )}
                  </div>

                  {/* WhatsApp-style Voice Call Centerpiece When Remote Video Is Off */}
                  {!effectiveSwapped && !hasRemoteVideo && (
                    <div className="flex flex-col items-center justify-center gap-3 text-center px-6 py-10">
                      <div className="relative flex items-center justify-center">
                        <div className="w-24 h-24 rounded-full bg-[#1f2c34] border border-white/15 text-white flex items-center justify-center text-2xl font-bold shadow-lg">
                          {(call.contactName || 'P').slice(0, 2).toUpperCase()}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <p className="text-lg font-semibold text-white tracking-tight">
                          {call.contactName}
                        </p>
                        <p className="text-xs text-slate-300 font-mono">{statusText}</p>
                      </div>
                      {iceWarning && !isConnected && (
                        <p className="max-w-xs text-[11px] text-amber-200 bg-amber-950/75 border border-amber-800/70 rounded-lg px-3 py-2 leading-relaxed">
                          {iceWarning}
                        </p>
                      )}
                      {(connectionState === 'disconnected' ||
                        connectionState === 'failed' ||
                        Boolean(iceWarning)) &&
                        onReconnect &&
                        !isMetaNative &&
                        !isConnected && (
                          <button
                            type="button"
                            onClick={onReconnect}
                            className="mt-1 h-9 px-4 rounded-full bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors shadow"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Sambung Ulang Audio/Video</span>
                          </button>
                        )}
                    </div>
                  )}
                </>
              )}

              {iceWarning && !isConnected && (effectiveSwapped || hasRemoteVideo) && (
                <div className="absolute top-16 left-1/2 -translate-x-1/2 z-30 max-w-[90%] px-3 py-1.5 rounded-full bg-slate-900/90 border border-amber-700/70 text-[11px] text-amber-200 text-center">
                  {iceWarning}
                </div>
              )}

              {/* Local Self-View: Floating Portrait Corner Card, or Full Stage When Swapped */}
              {hasLocalVideo && (
                <div
                  onClick={!effectiveSwapped ? () => setIsSwapped(true) : undefined}
                  title={!effectiveSwapped ? 'Klik untuk menukar tampilan kamera' : undefined}
                  className={
                    effectiveSwapped
                      ? 'w-full h-full flex items-center justify-center relative'
                      : `absolute bottom-24 right-3.5 z-20 ${
                          localIsWideDesktop ? 'w-36 aspect-video' : 'w-24 aspect-[3/4]'
                        } rounded-2xl overflow-hidden border border-white/25 bg-slate-950 shadow-xl cursor-pointer hover:border-emerald-400 transition-colors`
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
                        ? `w-full h-full ${
                            isScreenSharing || localIsWideDesktop ? 'object-contain' : 'object-cover'
                          } bg-[#0b141a] ${mirrorLocal ? '-scale-x-100' : ''}`
                        : `w-full h-full object-cover ${mirrorLocal ? '-scale-x-100' : ''}`
                    }
                  />
                  <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/60 text-[10px] font-medium text-white">
                    {isScreenSharing ? 'Layar Anda' : 'Anda'}
                  </span>
                </div>
              )}

              {/* Translucent Top Call Header Overlay (WhatsApp-style) */}
              <div className="absolute top-0 inset-x-0 z-30 px-3.5 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-6 bg-gradient-to-b from-black/80 via-black/45 to-transparent flex items-start justify-between gap-2 pointer-events-none">
                <div className="flex items-center gap-2.5 min-w-0 pointer-events-auto">
                  <div className="w-9 h-9 rounded-full bg-white/15 border border-white/20 text-white font-semibold text-xs flex items-center justify-center shrink-0 backdrop-blur-sm">
                    {isGroup ? (
                      <Users className="w-4 h-4" />
                    ) : (
                      (call.contactName || 'P').slice(0, 2).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <h3 className="text-sm font-semibold text-white truncate">
                        {call.contactName}
                      </h3>
                      {isGroup && (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-white/15 text-white shrink-0">
                          {totalParticipants}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-slate-200">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          isConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                        }`}
                      />
                      <span className="font-mono">{statusText}</span>
                      <span className="text-white/40">•</span>
                      <span className="truncate text-[10px] text-slate-300">{channelText}</span>
                      {isRecording && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-rose-600/90 text-white text-[9px] font-mono font-semibold">
                          <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                          <span>REC {formatTimer(recordingSec)}</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 pointer-events-auto">
                  {call.guestUrl && (
                    <button
                      type="button"
                      onClick={() => void copyGuestLink()}
                      className="h-8 w-8 rounded-full bg-black/45 hover:bg-black/70 text-white border border-white/15 inline-flex items-center justify-center backdrop-blur-sm transition-colors"
                      title="Salin tautan ruang panggilan"
                      aria-label="Salin tautan ruang panggilan"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {isPipSupported && (
                    <button
                      type="button"
                      onClick={() => void handleTogglePip()}
                      className={`h-8 w-8 rounded-full border inline-flex items-center justify-center backdrop-blur-sm transition-colors ${
                        isInPip
                          ? 'bg-emerald-600 border-emerald-400 text-white'
                          : 'bg-black/45 hover:bg-black/70 border-white/15 text-white'
                      }`}
                      title="Pop-out jendela mengambang (potrait)"
                      aria-label="Pop-out jendela mengambang"
                    >
                      <PictureInPicture2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onToggleExpand}
                    className="h-8 w-8 rounded-full bg-black/45 hover:bg-black/70 text-white border border-white/15 inline-flex items-center justify-center backdrop-blur-sm transition-colors"
                    title="Perkecil ke popup melayang"
                    aria-label="Perkecil tampilan panggilan"
                  >
                    <Minimize2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Translucent WhatsApp-style Floating Pill Control Bar */}
              <div className="absolute bottom-[calc(1rem+env(safe-area-inset-bottom))] inset-x-0 z-30 flex justify-center px-3 pointer-events-none">
                <div className="pointer-events-auto inline-flex items-center gap-2 px-3 py-2 rounded-full bg-[#1f2c34]/95 border border-white/12 shadow-2xl backdrop-blur-md">
                  <button
                    type="button"
                    onClick={onToggleMute}
                    title={isMuted ? 'Aktifkan mikrofon' : 'Bisukan mikrofon'}
                    aria-label={isMuted ? 'Aktifkan mikrofon' : 'Bisukan mikrofon'}
                    className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors shrink-0 ${
                      isMuted
                        ? 'bg-white text-slate-900'
                        : 'bg-white/10 hover:bg-white/20 text-white'
                    }`}
                  >
                    {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  </button>

                  {!isMetaNative && (
                    <>
                      <button
                        type="button"
                        onClick={onToggleVideo}
                        title={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                        aria-label={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                        className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors shrink-0 ${
                          isVideoOn
                            ? 'bg-white/20 text-white'
                            : 'bg-white/10 hover:bg-white/20 text-slate-300'
                        }`}
                      >
                        {isVideoOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                      </button>

                      {isVideoOn && (
                        <button
                          type="button"
                          onClick={onSwitchCamera}
                          className="h-11 w-11 rounded-full bg-white/10 hover:bg-white/20 text-white inline-flex items-center justify-center transition-colors shrink-0"
                          title="Ganti kamera"
                          aria-label="Ganti kamera"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={onToggleScreenShare}
                        title={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
                        aria-label={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
                        className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors shrink-0 ${
                          isScreenSharing
                            ? 'bg-amber-500 text-white'
                            : 'bg-white/10 hover:bg-white/20 text-white'
                        }`}
                      >
                        <MonitorUp className="w-4 h-4" />
                      </button>
                    </>
                  )}

                  {onToggleRecording && (
                    <button
                      type="button"
                      disabled={isUploadingRecording}
                      onClick={onToggleRecording}
                      title={
                        isRecording
                          ? 'Hentikan & simpan rekaman'
                          : 'Rekam panggilan ke linimasa & aset media'
                      }
                      aria-label={isRecording ? 'Stop Rekam' : 'Rekam Panggilan'}
                      className={`h-11 w-11 rounded-full inline-flex items-center justify-center transition-colors shrink-0 disabled:opacity-60 ${
                        isRecording
                          ? 'bg-rose-600/25 border border-rose-400 text-rose-300 animate-pulse'
                          : 'bg-white/10 hover:bg-white/20 text-rose-300'
                      }`}
                    >
                      {isRecording ? (
                        <Square className="w-4 h-4 fill-rose-400 text-rose-400" />
                      ) : (
                        <Disc className="w-4 h-4" />
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={onEnd}
                    title="Akhiri panggilan"
                    aria-label="Akhiri panggilan"
                    className="h-11 w-12 rounded-full bg-rose-600 hover:bg-rose-500 text-white inline-flex items-center justify-center transition-colors shrink-0 shadow-md"
                  >
                    <PhoneOff className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* WhatsApp-style Portrait Draggable Floating Overflow Card */
        <div
          style={{ transform: `translate3d(${dockOffset.x}px, ${dockOffset.y}px, 0)` }}
          className={`fixed bottom-16 sm:bottom-5 right-3 sm:right-5 z-[85] ${
            hasRemoteVideo || hasLocalVideo ? 'w-[178px] sm:w-[216px]' : 'w-[216px] sm:w-[236px]'
          } rounded-2xl bg-[#0b141a] text-white border border-white/15 shadow-2xl overflow-hidden select-none`}
        >
          {hasRemoteVideo || hasLocalVideo ? (
            /* Portrait Floating Video Card (WhatsApp PiP style) */
            <div className="relative aspect-[9/16] w-full bg-[#0b141a] overflow-hidden">
              {hasRemoteVideo ? (
                <video
                  ref={remoteVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full ${remoteIsWide ? 'object-contain' : 'object-cover'}`}
                />
              ) : (
                <video
                  ref={localVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full object-cover ${mirrorLocal ? '-scale-x-100' : ''}`}
                />
              )}

              {/* Mini Self-view PiP corner inside portrait overflow */}
              {hasRemoteVideo && hasLocalVideo && (
                <div className="absolute bottom-14 right-2 w-12 aspect-[3/4] rounded-lg overflow-hidden border border-white/30 bg-slate-950 shadow-md">
                  <video
                    ref={localVideoRef}
                    autoPlay
                    muted
                    playsInline
                    className={`w-full h-full object-cover ${mirrorLocal ? '-scale-x-100' : ''}`}
                  />
                </div>
              )}

              {/* Translucent Draggable Top Overlay */}
              <div
                onPointerDown={onDragStart}
                onPointerMove={onDragMove}
                onPointerUp={onDragEnd}
                className="absolute top-0 inset-x-0 px-2 pt-2 pb-4 bg-gradient-to-b from-black/80 to-transparent flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing"
              >
                <div className="flex items-center gap-1 min-w-0">
                  <GripHorizontal className="w-3 h-3 text-white/60 shrink-0" />
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      isConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  <span className="text-[11px] font-semibold text-white truncate">
                    {call.contactName}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {isPipSupported && (
                    <button
                      type="button"
                      onClick={() => void handleTogglePip()}
                      title="Pop-out keluar browser (potrait)"
                      aria-label="Pop-out keluar browser"
                      className={`h-6 w-6 rounded-full inline-flex items-center justify-center transition-colors ${
                        isInPip ? 'bg-emerald-600 text-white' : 'bg-black/50 hover:bg-black/75 text-white'
                      }`}
                    >
                      <PictureInPicture2 className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onToggleExpand}
                    title="Perbesar tampilan panggilan"
                    aria-label="Perbesar tampilan panggilan"
                    className="h-6 w-6 rounded-full bg-black/50 hover:bg-black/75 text-white inline-flex items-center justify-center transition-colors"
                  >
                    <Maximize2 className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {/* Timer & Recording Badge */}
              <div className="absolute top-8 left-2 flex items-center gap-1 pointer-events-none">
                <span className="px-1.5 py-0.5 rounded bg-black/55 text-[10px] font-mono text-slate-200">
                  {statusText}
                </span>
                {isRecording && (
                  <span className="px-1.5 py-0.5 rounded bg-rose-600/90 text-[9px] font-mono font-semibold text-white">
                    REC {formatTimer(recordingSec)}
                  </span>
                )}
              </div>

              {/* Compact Bottom Action Bar Overlay */}
              <div className="absolute bottom-0 inset-x-0 px-2 pb-2 pt-4 bg-gradient-to-t from-black/85 via-black/45 to-transparent flex items-center justify-center gap-1.5">
                <button
                  type="button"
                  onClick={onToggleMute}
                  title={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                  aria-label={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                  className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors ${
                    isMuted ? 'bg-white text-slate-900' : 'bg-white/15 hover:bg-white/25 text-white'
                  }`}
                >
                  {isMuted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                </button>
                {!isMetaNative && (
                  <button
                    type="button"
                    onClick={onToggleVideo}
                    title={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                    aria-label={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                    className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors ${
                      isVideoOn ? 'bg-white/20 text-white' : 'bg-white/15 hover:bg-white/25 text-slate-300'
                    }`}
                  >
                    {isVideoOn ? <Video className="w-3.5 h-3.5" /> : <VideoOff className="w-3.5 h-3.5" />}
                  </button>
                )}
                {onToggleRecording && (
                  <button
                    type="button"
                    disabled={isUploadingRecording}
                    onClick={onToggleRecording}
                    title={isRecording ? 'Hentikan rekaman' : 'Rekam panggilan'}
                    aria-label={isRecording ? 'Hentikan rekaman' : 'Rekam panggilan'}
                    className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors disabled:opacity-60 ${
                      isRecording
                        ? 'bg-rose-600/35 text-rose-200 animate-pulse'
                        : 'bg-white/15 hover:bg-white/25 text-rose-300'
                    }`}
                  >
                    {isRecording ? (
                      <Square className="w-3 h-3 fill-current" />
                    ) : (
                      <Disc className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onEnd}
                  title="Akhiri panggilan"
                  aria-label="Akhiri panggilan"
                  className="h-8 w-8 rounded-full bg-rose-600 hover:bg-rose-500 text-white inline-flex items-center justify-center transition-colors"
                >
                  <PhoneOff className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : (
            /* Portrait Audio-Only Floating Card */
            <div className="flex flex-col">
              <div
                onPointerDown={onDragStart}
                onPointerMove={onDragMove}
                onPointerUp={onDragEnd}
                className="px-2.5 py-2 bg-[#111b21] border-b border-white/10 flex items-center justify-between gap-1.5 cursor-grab active:cursor-grabbing"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <GripHorizontal className="w-3.5 h-3.5 text-white/50 shrink-0" />
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      isConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  <span className="text-[11px] font-semibold text-white truncate">
                    {call.contactName}
                    {isGroup ? ` (${totalParticipants})` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {isPipSupported && (
                    <button
                      type="button"
                      onClick={() => void handleTogglePip()}
                      title="Pop-out keluar browser (potrait)"
                      aria-label="Pop-out keluar browser"
                      className={`h-6 w-6 rounded-full inline-flex items-center justify-center transition-colors ${
                        isInPip ? 'bg-emerald-600 text-white' : 'bg-white/10 hover:bg-white/20 text-white'
                      }`}
                    >
                      <PictureInPicture2 className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onToggleExpand}
                    title="Perbesar tampilan panggilan"
                    aria-label="Perbesar tampilan panggilan"
                    className="h-6 w-6 rounded-full bg-white/10 hover:bg-white/20 text-white inline-flex items-center justify-center transition-colors"
                  >
                    <Maximize2 className="w-3 h-3" />
                  </button>
                </div>
              </div>

              <div className="py-4 px-3 flex flex-col items-center text-center gap-1.5 bg-[#0b141a]">
                <div className="w-12 h-12 rounded-full bg-[#1f2c34] border border-white/15 flex items-center justify-center text-sm font-bold text-white">
                  {isGroup ? <Users className="w-5 h-5" /> : (call.contactName || 'P').slice(0, 2).toUpperCase()}
                </div>
                <div className="text-[11px] font-mono text-slate-300">{statusText}</div>
                {isRecording && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-600/25 border border-rose-500/40 text-[10px] font-mono text-rose-200">
                    REC {formatTimer(recordingSec)}
                  </span>
                )}
              </div>

              <div className="px-2.5 pb-2.5 pt-1 flex items-center justify-center gap-1.5 bg-[#0b141a]">
                <button
                  type="button"
                  onClick={onToggleMute}
                  title={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                  aria-label={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                  className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors ${
                    isMuted ? 'bg-white text-slate-900' : 'bg-white/10 hover:bg-white/20 text-white'
                  }`}
                >
                  {isMuted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                </button>
                {!isMetaNative && (
                  <button
                    type="button"
                    onClick={onToggleVideo}
                    title={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                    aria-label={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                    className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors ${
                      isVideoOn ? 'bg-white/20 text-white' : 'bg-white/10 hover:bg-white/20 text-slate-300'
                    }`}
                  >
                    {isVideoOn ? <Video className="w-3.5 h-3.5" /> : <VideoOff className="w-3.5 h-3.5" />}
                  </button>
                )}
                {onToggleRecording && (
                  <button
                    type="button"
                    disabled={isUploadingRecording}
                    onClick={onToggleRecording}
                    title={isRecording ? 'Hentikan rekaman' : 'Rekam panggilan'}
                    aria-label={isRecording ? 'Hentikan rekaman' : 'Rekam panggilan'}
                    className={`h-8 w-8 rounded-full inline-flex items-center justify-center transition-colors disabled:opacity-60 ${
                      isRecording
                        ? 'bg-rose-600/35 text-rose-200 animate-pulse'
                        : 'bg-white/10 hover:bg-white/25 text-rose-300'
                    }`}
                  >
                    {isRecording ? (
                      <Square className="w-3 h-3 fill-current" />
                    ) : (
                      <Disc className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onEnd}
                  title="Akhiri panggilan"
                  aria-label="Akhiri panggilan"
                  className="h-8 w-8 rounded-full bg-rose-600 hover:bg-rose-500 text-white inline-flex items-center justify-center transition-colors"
                >
                  <PhoneOff className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
};
