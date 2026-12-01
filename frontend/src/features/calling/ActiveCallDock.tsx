import React, { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MonitorUp,
  Phone,
  PhoneOff,
  RefreshCw,
  Video,
  VideoOff,
} from 'lucide-react';
import type { CallSessionItem } from '../../types';
import type { WebRtcConnectionState } from './webrtcEngine';
import { shouldMirrorLocalPreview } from './webrtcEngine';
import { useToast } from '../../components/ui/ToastProvider';

interface ActiveCallDockProps {
  call: CallSessionItem;
  connectionState: WebRtcConnectionState;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  isMuted: boolean;
  isVideoOn: boolean;
  isScreenSharing: boolean;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare: () => void;
  onSwitchCamera: () => void;
  onEnd: () => void;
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
  isMuted,
  isVideoOn,
  isScreenSharing,
  isExpanded,
  onToggleExpand,
  onToggleMute,
  onToggleVideo,
  onToggleScreenShare,
  onSwitchCamera,
  onEnd,
}) => {
  const toast = useToast();
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  const hasRemoteVideo = Boolean(
    remoteStream && remoteStream.getVideoTracks().some((t) => t.readyState === 'live')
  );
  const isMetaNative = call.provider === 'META_CLOUD';

  useEffect(() => {
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream || null;
      if (remoteStream) {
        void remoteAudioRef.current.play().catch(() => {});
      }
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream || null;
      if (remoteStream) {
        void remoteVideoRef.current.play().catch(() => {});
      }
    }
  }, [remoteStream, isExpanded]);

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream || null;
      if (localStream) {
        void localVideoRef.current.play().catch(() => {});
      }
    }
  }, [localStream, isExpanded, isVideoOn, isScreenSharing]);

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
      : call.status === 'RINGING' && call.provider === 'WEBRTC_ROOM'
      ? 'Menunggu pelanggan membuka tautan...'
      : call.status === 'RINGING'
      ? 'Berdering...'
      : 'Menghubungkan...';

  const copyGuestLink = async () => {
    if (!call.guestUrl) return;
    try {
      await navigator.clipboard.writeText(call.guestUrl);
      toast.success('Tautan panggilan disalin ke clipboard.');
    } catch {
      toast.error('Gagal menyalin tautan panggilan.');
    }
  };

  return (
    <>
      <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

      {isExpanded ? (
        <div className="fixed inset-0 z-[95] bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6">
          <div className="w-full max-w-4xl rounded-xl bg-slate-900 border border-slate-700 overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
            <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      connectionState === 'connected' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  <h3 className="text-sm font-semibold text-white truncate">{call.contactName}</h3>
                  <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 shrink-0">
                    {isMetaNative ? 'WhatsApp Official' : call.channelLabel}
                  </span>
                </div>
                <p className="text-xs text-slate-400 font-mono mt-0.5">{statusText}</p>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {call.guestUrl && (
                  <button
                    type="button"
                    onClick={() => void copyGuestLink()}
                    className="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5 border border-slate-700"
                    title="Salin tautan ruang panggilan"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Salin Tautan</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onToggleExpand}
                  className="h-8 w-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center justify-center border border-slate-700"
                  title="Perkecil jendela panggilan"
                >
                  <Minimize2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="relative flex-1 bg-slate-950 min-h-[340px] sm:min-h-[440px] flex items-center justify-center overflow-hidden">
              {hasRemoteVideo ? (
                <video
                  ref={remoteVideoRef}
                  autoPlay
                  playsInline
                  className="w-full h-full object-contain bg-black"
                />
              ) : (
                <div className="flex flex-col items-center justify-center gap-3 text-center px-6">
                  <div className="w-20 h-20 rounded-full bg-slate-800 border border-slate-700 text-slate-200 flex items-center justify-center text-2xl font-bold">
                    {(call.contactName || 'P').slice(0, 1).toUpperCase()}
                  </div>
                  <div>
                    <p className="text-base font-semibold text-white">{call.contactName}</p>
                    <p className="text-xs text-slate-400 mt-1">{statusText}</p>
                  </div>
                </div>
              )}

              {/* Local self-preview PiP */}
              {(isVideoOn || isScreenSharing) && localStream && (
                <div className="absolute bottom-3 right-3 w-32 sm:w-44 aspect-video rounded-lg overflow-hidden border border-slate-600 bg-black shadow-lg">
                  <video
                    ref={localVideoRef}
                    autoPlay
                    muted
                    playsInline
                    className={`w-full h-full object-cover ${
                      shouldMirrorLocalPreview(localStream, isScreenSharing) ? '-scale-x-100' : ''
                    }`}
                  />
                </div>
              )}
            </div>

            <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex items-center justify-center gap-2.5 flex-wrap">
              <button
                type="button"
                onClick={onToggleMute}
                className={`h-10 px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                  isMuted
                    ? 'bg-rose-600 text-white hover:bg-rose-700'
                    : 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700'
                }`}
              >
                {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                <span>{isMuted ? 'Suara Mati' : 'Mikrofon'}</span>
              </button>

              {!isMetaNative && (
                <>
                  <button
                    type="button"
                    onClick={onToggleVideo}
                    className={`h-10 px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                      isVideoOn
                        ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                        : 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700'
                    }`}
                  >
                    {isVideoOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                    <span>{isVideoOn ? 'Kamera Aktif' : 'Aktifkan Kamera'}</span>
                  </button>

                  {isVideoOn && (
                    <button
                      type="button"
                      onClick={onSwitchCamera}
                      className="h-10 px-3 rounded-lg bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700 text-xs font-semibold inline-flex items-center gap-1.5"
                      title="Ganti kamera"
                    >
                      <RefreshCw className="w-4 h-4" />
                      <span className="hidden sm:inline">Ganti Kamera</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={onToggleScreenShare}
                    className={`h-10 px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                      isScreenSharing
                        ? 'bg-amber-600 text-white hover:bg-amber-700'
                        : 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700'
                    }`}
                  >
                    <MonitorUp className="w-4 h-4" />
                    <span>{isScreenSharing ? 'Hentikan Layar' : 'Bagikan Layar'}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={onEnd}
                className="h-10 px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <PhoneOff className="w-4 h-4" />
                <span>Akhiri Panggilan</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="fixed bottom-4 right-4 z-[85] w-[330px] max-w-[calc(100vw-2rem)] rounded-xl bg-slate-900 text-white border border-slate-700 shadow-2xl overflow-hidden">
          <div className="p-3 flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-full bg-emerald-600/20 border border-emerald-500/40 text-emerald-300 flex items-center justify-center shrink-0">
                {call.mediaType === 'VIDEO' ? (
                  <Video className="w-4 h-4" />
                ) : (
                  <Phone className="w-4 h-4" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-white truncate">{call.contactName}</p>
                <p className="text-[11px] text-slate-300 font-mono truncate">{statusText}</p>
              </div>
            </div>

            <button
              type="button"
              onClick={onToggleExpand}
              title="Perbesar tampilan panggilan"
              className="h-8 w-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center justify-center shrink-0"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="px-3 pb-3 flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onToggleMute}
                title={isMuted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon'}
                className={`h-8 w-8 rounded-lg inline-flex items-center justify-center transition-colors ${
                  isMuted
                    ? 'bg-rose-600 text-white'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                }`}
              >
                {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>

              {!isMetaNative && (
                <button
                  type="button"
                  onClick={onToggleVideo}
                  title={isVideoOn ? 'Matikan kamera' : 'Aktifkan kamera'}
                  className={`h-8 w-8 rounded-lg inline-flex items-center justify-center transition-colors ${
                    isVideoOn
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                  }`}
                >
                  {isVideoOn ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                </button>
              )}

              {call.guestUrl && (
                <button
                  type="button"
                  onClick={() => void copyGuestLink()}
                  title="Salin tautan panggilan"
                  className="h-8 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium inline-flex items-center gap-1"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Salin</span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onEnd}
              className="h-8 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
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
