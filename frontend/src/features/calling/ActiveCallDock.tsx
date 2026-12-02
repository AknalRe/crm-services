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
    setDockOffset({
      x: Math.min(20, Math.max(-window.innerWidth + 360, dragRef.current.origX + dx)),
      y: Math.min(60, Math.max(-window.innerHeight + 160, dragRef.current.origY + dy)),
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
        <div className="fixed inset-0 z-[95] bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-0 sm:p-5">
          <div className="w-full h-full sm:h-auto sm:max-w-4xl rounded-none sm:rounded-xl bg-white border-0 sm:border sm:border-gray-200 overflow-hidden shadow-2xl flex flex-col sm:max-h-[90vh]">
            {/* Clean Light CRM Header */}
            <div className="px-4 py-3 bg-white border-b border-gray-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 font-semibold text-xs flex items-center justify-center shrink-0">
                  {isGroup ? (
                    <Users className="w-4 h-4" />
                  ) : (
                    (call.contactName || 'P').slice(0, 2).toUpperCase()
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-gray-900 truncate">
                      {call.contactName}
                    </h3>
                    <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-gray-100 text-gray-700 border border-gray-200 shrink-0">
                      {channelText}
                    </span>
                    {isGroup && (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 shrink-0 inline-flex items-center gap-1">
                        <Users className="w-3 h-3" />
                        <span>{totalParticipants} Peserta</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        isConnected ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                      }`}
                    />
                    <span className="text-xs text-gray-500 font-mono">{statusText}</span>
                    {isRecording && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-mono font-semibold ml-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-600 animate-pulse" />
                        <span>REC {formatTimer(recordingSec)}</span>
                      </span>
                    )}
                    {isUploadingRecording && !isRecording && (
                      <span className="text-[10px] font-medium text-indigo-600 ml-1">
                        • Menyimpan rekaman...
                      </span>
                    )}
                    {isInPip && (
                      <span className="text-[10px] font-medium text-indigo-600 ml-1">
                        • Mode Pop-out Aktif
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {call.guestUrl && (
                  <button
                    type="button"
                    onClick={() => void copyGuestLink()}
                    className="h-8 px-2.5 rounded-lg bg-white hover:bg-gray-50 text-gray-700 text-xs font-medium inline-flex items-center gap-1.5 border border-gray-200 transition-colors"
                    title="Salin tautan ruang panggilan"
                  >
                    <Copy className="w-3.5 h-3.5 text-gray-500" />
                    <span className="hidden sm:inline">Salin Tautan</span>
                  </button>
                )}
                {isPipSupported && (
                  <button
                    type="button"
                    onClick={() => void handleTogglePip()}
                    className={`h-8 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border transition-colors ${
                      isInPip
                        ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                        : 'bg-white hover:bg-gray-50 text-gray-700 border-gray-200'
                    }`}
                    title="Tampilkan sebagai jendela mengambang di luar browser"
                  >
                    <PictureInPicture2 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Pop-out</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onToggleExpand}
                  className="h-8 w-8 rounded-lg bg-white hover:bg-gray-50 text-gray-600 inline-flex items-center justify-center border border-gray-200 transition-colors"
                  title="Perkecil ke dock mengambang"
                >
                  <Minimize2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Video Stage (click small PiP preview to swap main/PiP positions) */}
            <div className="relative flex-1 min-h-0 bg-slate-900 sm:min-h-[430px] flex items-center justify-center overflow-hidden p-0 sm:p-3">
              {isGroup && !effectiveSwapped ? (
                <GroupPeerStage
                  peers={remotePeers}
                  groupName={call.contactName}
                  statusText={statusText}
                  connectionState={connectionState}
                  iceWarning={iceWarning}
                  onReconnect={onReconnect}
                  waitingHint="Tautan panggilan grup telah terkirim. Menunggu anggota grup bergabung..."
                />
              ) : (
                <>
                  {/* Remote Video: Main stage by default, or clickable corner PiP when swapped */}
                  <div
                    onClick={effectiveSwapped ? () => setIsSwapped(false) : undefined}
                    title={effectiveSwapped ? 'Klik untuk menukar tampilan video' : undefined}
                    className={
                      effectiveSwapped
                        ? `absolute bottom-3 right-3 z-20 ${
                            remoteIsWide
                              ? 'w-36 sm:w-44 aspect-video'
                              : 'w-24 sm:w-28 aspect-[3/4]'
                          } rounded-xl sm:rounded-lg overflow-hidden border border-white/25 bg-slate-950 shadow-lg cursor-pointer hover:border-indigo-400 transition-colors flex items-center justify-center`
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
                          : `w-full h-full sm:w-auto sm:h-auto sm:max-w-full sm:max-h-[62vh] sm:rounded-lg ${
                              remoteVideoSize.w > remoteVideoSize.h * 1.45 ? 'object-contain' : 'object-cover sm:object-contain'
                            } bg-black sm:shadow-md ${hasRemoteVideo ? 'block' : 'hidden'}`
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

                  {/* Audio-only placeholder on main stage when not swapped and no remote video */}
                  {!effectiveSwapped && !hasRemoteVideo && (
                    <div className="flex flex-col items-center justify-center gap-3 text-center px-6 py-10">
                      <div className="w-20 h-20 rounded-full bg-slate-800 border border-slate-700 text-white flex items-center justify-center text-2xl font-bold">
                        {(call.contactName || 'P').slice(0, 2).toUpperCase()}
                      </div>
                      <div>
                        <p className="text-base font-semibold text-white">{call.contactName}</p>
                        <p className="text-xs text-slate-400 mt-1">{statusText}</p>
                      </div>
                      {iceWarning && !isConnected && (
                        <p className="max-w-xs text-[11px] text-amber-200 bg-amber-950/70 border border-amber-800/70 rounded-lg px-3 py-2 leading-relaxed">
                          {iceWarning}
                        </p>
                      )}
                      {(connectionState === 'disconnected' || connectionState === 'failed' || Boolean(iceWarning)) &&
                        onReconnect &&
                        !isMetaNative &&
                        !isConnected && (
                          <button
                            type="button"
                            onClick={onReconnect}
                            className="mt-1 h-9 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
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
                <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-[92%] px-3 py-1.5 rounded-lg bg-slate-900/90 border border-amber-700/70 text-[11px] text-amber-200 text-center">
                  {iceWarning}
                </div>
              )}

              {/* Local Video: Clickable corner PiP by default, or Main stage when swapped */}
              {hasLocalVideo && (
                <div
                  onClick={!effectiveSwapped ? () => setIsSwapped(true) : undefined}
                  title={!effectiveSwapped ? 'Klik untuk memperbesar video Anda' : undefined}
                  className={
                    effectiveSwapped
                      ? 'w-full h-full flex items-center justify-center relative'
                      : `absolute bottom-3 right-3 z-20 ${
                          isScreenSharing ? 'w-36 aspect-video' : 'w-24 aspect-[3/4]'
                        } ${
                          localIsWideDesktop ? 'sm:w-44 sm:aspect-video' : 'sm:w-28 sm:aspect-[3/4]'
                        } rounded-xl sm:rounded-lg overflow-hidden border border-white/25 bg-slate-950 shadow-lg cursor-pointer hover:border-indigo-400 transition-colors`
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
                        ? `w-full h-full sm:w-auto sm:h-auto sm:max-w-full sm:max-h-[62vh] sm:rounded-lg ${
                            isScreenSharing ? 'object-contain' : 'object-cover sm:object-contain'
                          } bg-black sm:shadow-md ${mirrorLocal ? '-scale-x-100' : ''}`
                        : `w-full h-full object-cover ${mirrorLocal ? '-scale-x-100' : ''}`
                    }
                  />
                  <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/65 text-[10px] font-medium text-white">
                    {isScreenSharing ? 'Layar Anda' : 'Anda'}
                  </span>
                </div>
              )}
            </div>

            {/* Clean Light CRM Control Bar (1 compact centered row on mobile, labeled toolbar on desktop) */}
            <div className="px-3 sm:px-4 pt-2.5 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:py-3 bg-white border-t border-gray-200 flex items-center justify-center sm:justify-between gap-2 shrink-0">
              <div className="flex items-center justify-center gap-2 sm:gap-2">
                <button
                  type="button"
                  onClick={onToggleMute}
                  title={isMuted ? 'Aktifkan mikrofon' : 'Bisukan mikrofon'}
                  aria-label={isMuted ? 'Aktifkan mikrofon' : 'Bisukan mikrofon'}
                  className={`h-11 w-11 sm:h-9 sm:w-auto sm:px-3 rounded-full sm:rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 border transition-colors shrink-0 ${
                    isMuted
                      ? 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
                      : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  <span className="hidden sm:inline">{isMuted ? 'Suara Mati' : 'Mikrofon'}</span>
                </button>

                {!isMetaNative && (
                  <>
                    <button
                      type="button"
                      onClick={onToggleVideo}
                      title={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                      aria-label={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                      className={`h-11 w-11 sm:h-9 sm:w-auto sm:px-3 rounded-full sm:rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 border transition-colors shrink-0 ${
                        isVideoOn
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
                          : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      {isVideoOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                      <span className="hidden sm:inline">{isVideoOn ? 'Kamera Aktif' : 'Kamera'}</span>
                    </button>

                    {isVideoOn && (
                      <button
                        type="button"
                        onClick={onSwitchCamera}
                        className="h-11 w-11 sm:h-9 sm:w-auto sm:px-2.5 rounded-full sm:rounded-lg bg-white text-gray-700 hover:bg-gray-50 border border-gray-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors shrink-0"
                        title="Ganti kamera"
                        aria-label="Ganti kamera"
                      >
                        <RefreshCw className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span className="hidden md:inline">Ganti Kamera</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={onToggleScreenShare}
                      title={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
                      aria-label={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
                      className={`h-11 w-11 sm:h-9 sm:w-auto sm:px-3 rounded-full sm:rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 border transition-colors shrink-0 ${
                        isScreenSharing
                          ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                          : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      <MonitorUp className="w-4 h-4" />
                      <span className="hidden sm:inline">{isScreenSharing ? 'Hentikan Layar' : 'Bagikan Layar'}</span>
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
                        ? 'Hentikan & simpan rekaman ke percakapan'
                        : 'Rekam panggilan/video call ke linimasa & aset media'
                    }
                    aria-label={isRecording ? 'Stop Rekam' : 'Rekam Panggilan'}
                    className={`h-11 w-11 sm:h-9 sm:w-auto sm:px-3 rounded-full sm:rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 border transition-colors shrink-0 disabled:opacity-60 ${
                      isRecording
                        ? 'bg-rose-50 text-rose-700 border-rose-300 hover:bg-rose-100'
                        : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    {isRecording ? (
                      <Square className="w-3.5 h-3.5 fill-rose-600 text-rose-600" />
                    ) : (
                      <Disc className="w-4 h-4 text-rose-600" />
                    )}
                    <span className="hidden sm:inline">
                      {isRecording
                        ? `Stop (${formatTimer(recordingSec)})`
                        : isUploadingRecording
                        ? 'Menyimpan...'
                        : 'Rekam'}
                    </span>
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={onEnd}
                title="Akhiri panggilan"
                aria-label="Akhiri panggilan"
                className="h-11 px-4 sm:h-9 sm:px-4 rounded-full sm:rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors shrink-0"
              >
                <PhoneOff className="w-4 h-4" />
                <span className="hidden sm:inline">Akhiri Panggilan</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Light, Draggable Floating Mini-Dock (edge-safe on mobile, positioned above chat composer on desktop) */
        <div
          style={{ transform: `translate3d(${dockOffset.x}px, ${dockOffset.y}px, 0)` }}
          className="fixed bottom-16 sm:bottom-20 left-3 right-3 sm:left-auto sm:right-4 z-[85] sm:w-[330px] rounded-xl bg-white text-gray-900 border border-gray-200 shadow-xl overflow-hidden select-none"
        >
          {/* Draggable Header */}
          <div
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing"
          >
            <div className="flex items-center gap-2 min-w-0">
              <GripHorizontal className="w-3.5 h-3.5 text-gray-400 shrink-0" />
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  isConnected ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                }`}
              />
              <span className="text-xs font-semibold text-gray-900 truncate">
                {call.contactName}
                {isGroup ? ` (${totalParticipants})` : ''}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {isRecording && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-mono font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-600 animate-pulse" />
                  <span>{formatTimer(recordingSec)}</span>
                </span>
              )}
              <span className="text-[11px] font-mono text-gray-500 mr-1">{statusText}</span>
              {isPipSupported && (
                <button
                  type="button"
                  onClick={() => void handleTogglePip()}
                  title="Pop-out (tetap tampil di luar browser)"
                  className={`h-7 w-7 rounded-md inline-flex items-center justify-center border transition-colors ${
                    isInPip
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-100'
                  }`}
                >
                  <PictureInPicture2 className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={onToggleExpand}
                title="Perbesar tampilan panggilan"
                className="h-7 w-7 rounded-md bg-white hover:bg-gray-100 text-gray-600 border border-gray-200 inline-flex items-center justify-center transition-colors"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Live Remote Video Preview when Video is Active */}
          {hasRemoteVideo && (
            <div className="relative bg-slate-950 aspect-video w-full overflow-hidden">
              <video
                ref={remoteVideoRef}
                autoPlay
                muted
                playsInline
                className="w-full h-full object-contain"
              />
            </div>
          )}

          {/* Compact Action Row */}
          <div className="px-3 py-2.5 flex items-center justify-between gap-1.5 bg-white">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={onToggleMute}
                title={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center transition-colors ${
                  isMuted
                    ? 'bg-rose-50 border-rose-200 text-rose-700'
                    : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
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
                    className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center transition-colors ${
                      isVideoOn
                        ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                        : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    {isVideoOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                  </button>

                  <button
                    type="button"
                    onClick={onToggleScreenShare}
                    title={isScreenSharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
                    className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center transition-colors ${
                      isScreenSharing
                        ? 'bg-amber-50 border-amber-300 text-amber-800'
                        : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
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
                  title={isRecording ? 'Hentikan & simpan rekaman' : 'Rekam panggilan'}
                  className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center transition-colors disabled:opacity-60 ${
                    isRecording
                      ? 'bg-rose-50 border-rose-300 text-rose-700'
                      : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  {isRecording ? (
                    <Square className="w-3.5 h-3.5 fill-rose-600 text-rose-600" />
                  ) : (
                    <Disc className="w-4 h-4 text-rose-600" />
                  )}
                </button>
              )}

              {call.guestUrl && (
                <button
                  type="button"
                  onClick={() => void copyGuestLink()}
                  title="Salin tautan panggilan"
                  className="h-8 px-2 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 text-[11px] font-medium inline-flex items-center gap-1 transition-colors"
                >
                  <Copy className="w-3.5 h-3.5 text-gray-500" />
                  <span>Salin</span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onEnd}
              className="h-8 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              <span>Tutup</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
};
