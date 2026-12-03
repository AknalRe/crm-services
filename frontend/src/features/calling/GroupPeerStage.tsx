import React, { useEffect, useRef, useState } from 'react';
import { Maximize2, MicOff, Minimize2, MonitorUp, RefreshCw, Users } from 'lucide-react';
import type { RemotePeerState } from './multiPeerEngine';
import type { WebRtcConnectionState } from './webrtcEngine';

const PeerAudioBinding: React.FC<{ stream: MediaStream }> = ({ stream }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    el.play().catch(() => {
      // Browser autoplay may require user gesture if muted/suspended
    });
  }, [stream]);

  return <audio ref={audioRef} autoPlay playsInline className="hidden" />;
};

export const GroupAudioStreams: React.FC<{ peers: RemotePeerState[] }> = ({ peers }) => (
  <>
    {peers.map((peer) => (
      <PeerAudioBinding key={peer.participantId} stream={peer.stream} />
    ))}
  </>
);

interface PeerTileProps {
  peer: RemotePeerState;
  compact?: boolean;
  portraitMode?: boolean;
  isSpotlight?: boolean;
  showSpotlightToggle?: boolean;
  onToggleSpotlight?: (participantId: string) => void;
}

export const PeerVideoTile: React.FC<PeerTileProps> = ({
  peer,
  compact = false,
  portraitMode = false,
  isSpotlight = false,
  showSpotlightToggle = false,
  onToggleSpotlight,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoSize, setVideoSize] = useState({ w: 0, h: 0 });

  const hasLiveVideo = peer.stream
    .getVideoTracks()
    .some((t) => t.readyState === 'live' && !t.muted);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (hasLiveVideo) {
      if (el.srcObject !== peer.stream) {
        el.srcObject = peer.stream;
      }
      el.play().catch(() => {});
    } else {
      el.srcObject = null;
    }
  }, [peer.stream, hasLiveVideo]);

  const isWide = videoSize.w > 0 && videoSize.h > 0 && videoSize.w > videoSize.h * 1.35;
  const initials = (peer.displayName || 'P').slice(0, 2).toUpperCase();

  return (
    <div
      className={`relative rounded-xl overflow-hidden bg-slate-950 border ${
        peer.connectionState === 'connected' ? 'border-slate-700/80' : 'border-amber-600/60'
      } flex items-center justify-center min-h-0 ${
        compact ? 'w-32 sm:w-40 h-full shrink-0' : 'w-full h-full'
      }`}
    >
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            setVideoSize({ w: v.videoWidth, h: v.videoHeight });
          }
        }}
        onResize={(e) => {
          const v = e.currentTarget;
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            setVideoSize({ w: v.videoWidth, h: v.videoHeight });
          }
        }}
        className={
          hasLiveVideo
            ? `w-full h-full ${
                peer.screenSharing || isWide
                  ? 'object-contain'
                  : portraitMode
                  ? 'object-cover'
                  : isSpotlight
                  ? 'object-contain'
                  : 'object-cover sm:object-contain'
              }`
            : 'hidden'
        }
      />

      {!hasLiveVideo && (
        <div className="flex flex-col items-center justify-center gap-1.5 px-2 text-center">
          <div
            className={`${
              compact ? 'w-10 h-10 text-xs' : 'w-14 h-14 sm:w-16 sm:h-16 text-lg'
            } rounded-full bg-slate-800 border border-slate-700 text-white font-semibold flex items-center justify-center`}
          >
            {initials}
          </div>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              {peer.connectionState === 'connected' ? 'Audio aktif' : 'Menghubungkan...'}
            </span>
          )}
        </div>
      )}

      {/* Top status badge & spotlight control */}
      <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-1 pointer-events-none">
        <div className="flex items-center gap-1">
          {peer.screenSharing && (
            <span className="px-1.5 py-0.5 rounded bg-amber-600/90 text-white text-[10px] font-medium inline-flex items-center gap-1">
              <MonitorUp className="w-3 h-3" />
              {!compact && <span>Layar</span>}
            </span>
          )}
        </div>
        {showSpotlightToggle && onToggleSpotlight && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSpotlight(peer.participantId);
            }}
            title={isSpotlight ? 'Kembali ke tampilan grid' : 'Perbesar peserta ini'}
            aria-label={isSpotlight ? 'Kembali ke tampilan grid' : 'Perbesar peserta ini'}
            className="pointer-events-auto h-7 w-7 rounded-lg bg-black/60 hover:bg-black/80 text-white border border-white/15 inline-flex items-center justify-center transition-colors"
          >
            {isSpotlight ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>

      {/* Bottom identity & mic bar */}
      <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-1.5 pointer-events-none">
        <div className="px-2 py-0.5 rounded-md bg-black/70 text-white text-[11px] font-medium inline-flex items-center gap-1.5 max-w-full truncate">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              peer.connectionState === 'connected' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
            }`}
          />
          <span className="truncate">{peer.displayName}</span>
          {peer.role === 'agent' && (
            <span className="text-[9px] font-semibold px-1 py-0 rounded bg-indigo-500/80 text-white shrink-0">
              CS
            </span>
          )}
        </div>

        {peer.muted && (
          <span
            className="h-6 w-6 rounded-md bg-rose-600/90 text-white inline-flex items-center justify-center shrink-0"
            title="Mikrofon dibisukan"
          >
            <MicOff className="w-3.5 h-3.5" />
          </span>
        )}
      </div>
    </div>
  );
};

interface GroupPeerStageProps {
  peers: RemotePeerState[];
  groupName: string;
  statusText: string;
  connectionState: WebRtcConnectionState;
  iceWarning?: string | null;
  onReconnect?: () => void;
  waitingHint?: string;
  portraitMode?: boolean;
}

export const GroupPeerStage: React.FC<GroupPeerStageProps> = ({
  peers,
  groupName,
  statusText,
  connectionState,
  iceWarning,
  onReconnect,
  waitingHint,
  portraitMode = false,
}) => {
  const [spotlightId, setSpotlightId] = useState<string | null>(null);

  useEffect(() => {
    if (spotlightId && !peers.some((p) => p.participantId === spotlightId)) {
      setSpotlightId(null);
    }
  }, [peers, spotlightId]);

  if (peers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 text-center px-6 py-10">
        <div className="w-20 h-20 rounded-full bg-slate-800 border border-slate-700 text-white flex items-center justify-center">
          <Users className="w-9 h-9 text-indigo-300" />
        </div>
        <div>
          <p className="text-base font-semibold text-white">{groupName}</p>
          <p className="text-xs text-slate-400 mt-1">
            {waitingHint || statusText}
          </p>
        </div>
        {iceWarning && connectionState !== 'connected' && (
          <p className="max-w-xs text-[11px] text-amber-200 bg-amber-950/70 border border-amber-800/70 rounded-lg px-3 py-2 leading-relaxed">
            {iceWarning}
          </p>
        )}
        {(connectionState === 'disconnected' || connectionState === 'failed') && onReconnect && (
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
    );
  }

  const spotlightPeer = spotlightId
    ? peers.find((p) => p.participantId === spotlightId) || null
    : null;

  if (spotlightPeer && peers.length > 1) {
    const others = peers.filter((p) => p.participantId !== spotlightPeer.participantId);
    return (
      <div className="w-full h-full flex flex-col gap-2 p-2 sm:p-3 min-h-0">
        <div className="flex-1 min-h-0">
          <PeerVideoTile
            peer={spotlightPeer}
            portraitMode={portraitMode}
            isSpotlight
            showSpotlightToggle
            onToggleSpotlight={() => setSpotlightId(null)}
          />
        </div>
        <div className="h-24 sm:h-28 flex items-center gap-2 overflow-x-auto pb-0.5 shrink-0">
          {others.map((peer) => (
            <PeerVideoTile
              key={peer.participantId}
              peer={peer}
              compact
              portraitMode={portraitMode}
              showSpotlightToggle
              onToggleSpotlight={(id) => setSpotlightId(id)}
            />
          ))}
        </div>
      </div>
    );
  }

  const gridColsClass = portraitMode
    ? peers.length <= 2
      ? 'grid-cols-1'
      : 'grid-cols-2'
    : peers.length === 1
    ? 'grid-cols-1'
    : peers.length === 2
    ? 'grid-cols-1 sm:grid-cols-2'
    : peers.length <= 4
    ? 'grid-cols-2'
    : 'grid-cols-2 lg:grid-cols-3';

  return (
    <div className={`w-full h-full grid ${gridColsClass} gap-2 p-2 sm:p-2.5 min-h-0 auto-rows-fr`}>
      {peers.map((peer) => (
        <PeerVideoTile
          key={peer.participantId}
          peer={peer}
          portraitMode={portraitMode}
          isSpotlight={peers.length === 1}
          showSpotlightToggle={peers.length > 1}
          onToggleSpotlight={(id) => setSpotlightId(id)}
        />
      ))}
    </div>
  );
};
