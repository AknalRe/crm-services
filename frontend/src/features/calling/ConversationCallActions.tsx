import React, { useCallback, useEffect, useState } from 'react';
import { Phone, PhoneCall, Send, Video } from 'lucide-react';
import api from '../../services/api';
import { subscribeLiveEvent } from '../../services/liveEvents';
import type { ChannelCallCapabilities, Conversation } from '../../types';
import { useCall } from './CallProvider';

interface ConversationCallActionsProps {
  conversation: Conversation;
  canCall: boolean;
  compact?: boolean;
  size?: 'sm' | 'md';
}

export const ConversationCallActions: React.FC<ConversationCallActionsProps> = ({
  conversation,
  canCall,
  compact = false,
  size = 'sm',
}) => {
  const { activeCall, busy, startOutboundCall, requestMetaPermission } = useCall();
  const [capabilities, setCapabilities] = useState<ChannelCallCapabilities | null>(null);
  const [showMetaMenu, setShowMetaMenu] = useState(false);

  const isGroup = Boolean(
    conversation.isGroup || conversation.externalThreadId?.toLowerCase().endsWith('@g.us')
  );
  const channel = String(conversation.channel || 'WHATSAPP').toUpperCase();

  const fetchCaps = useCallback(async () => {
    if (!conversation.id) {
      setCapabilities(null);
      return;
    }
    try {
      const res = await api.getConversationCallCapabilities(conversation.id);
      setCapabilities(res.capabilities);
    } catch {
      // Fallback to conservative default if endpoint unavailable
      setCapabilities(null);
    }
  }, [conversation.id]);

  useEffect(() => {
    setShowMetaMenu(false);
    void fetchCaps();
  }, [fetchCaps]);

  useEffect(() => {
    return subscribeLiveEvent('calls:update', (evt) => {
      const action = evt?.data?.action;
      if (action === 'permission_updated' || action === 'permission_requested') {
        void fetchCaps();
      }
    });
  }, [fetchCaps]);

  if (!canCall) return null;
  if (capabilities && !capabilities.enabled) return null;

  const isMetaCloud = !isGroup && channel === 'WHATSAPP_CLOUD';
  const permStatus = capabilities?.voiceOutbound.permissionStatus || 'NONE';
  const videoSupported = capabilities ? capabilities.videoOutbound.supported : true;
  const inAnotherCall = Boolean(activeCall);

  const voiceTitle = isGroup
    ? 'Mulai Panggilan Suara Grup (Kirim Tautan Ruang Panggilan ke Grup)'
    : isMetaCloud
    ? permStatus === 'GRANTED'
      ? 'Telepon Suara WhatsApp Official (Native)'
      : 'Telepon Suara (WhatsApp Official / Tautan Web)'
    : 'Mulai Panggilan Suara (Kirim Tautan Ruang Panggilan)';

  const videoTitle = isGroup
    ? 'Mulai Video Call Grup (Multi-Peserta via Tautan Grup)'
    : isMetaCloud
    ? 'Mulai Video Call (Kirim Tautan Video via WhatsApp Official)'
    : 'Mulai Video Call (Kirim Tautan Ruang Video)';

  const handleVoiceClick = async () => {
    if (inAnotherCall || busy) return;
    if (isMetaCloud) {
      if (permStatus === 'GRANTED') {
        await startOutboundCall({
          conversationId: conversation.id,
          mediaType: 'VOICE',
          mode: 'META_CLOUD',
        });
      } else {
        setShowMetaMenu((v) => !v);
      }
      return;
    }

    await startOutboundCall({
      conversationId: conversation.id,
      mediaType: 'VOICE',
      mode: 'WEBRTC_ROOM',
    });
  };

  const handleVideoClick = async () => {
    if (inAnotherCall || busy || !videoSupported) return;
    setShowMetaMenu(false);
    await startOutboundCall({
      conversationId: conversation.id,
      mediaType: 'VIDEO',
      mode: 'WEBRTC_ROOM',
    });
  };

  const compactSizeCls = size === 'md' ? 'h-8 w-8' : 'h-7 w-7';
  const regularSizeCls = size === 'md' ? 'h-8 px-2.5' : 'h-7 px-2';
  const iconSizeCls = compact && size === 'md' ? 'w-4 h-4' : 'w-3.5 h-3.5';

  const btnBase = compact
    ? `${compactSizeCls} rounded-md border border-gray-200 bg-white hover:bg-emerald-50 active:bg-emerald-100 hover:text-emerald-700 hover:border-emerald-200 text-gray-600 inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed`
    : `${regularSizeCls} rounded-md border border-gray-200 bg-white hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200 text-slate-700 text-[11px] font-medium inline-flex items-center gap-1 shrink-0 transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed`;

  const videoBtnBase = compact
    ? `${compactSizeCls} rounded-md border border-gray-200 bg-white hover:bg-indigo-50 active:bg-indigo-100 hover:text-indigo-700 hover:border-indigo-200 text-gray-600 inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed`
    : `${regularSizeCls} rounded-md border border-gray-200 bg-white hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200 text-slate-700 text-[11px] font-medium inline-flex items-center gap-1 shrink-0 transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed`;

  return (
    <div className={`relative inline-flex items-center ${size === 'md' ? 'gap-1' : 'gap-1.5'} shrink-0`}>
      <button
        type="button"
        disabled={busy || inAnotherCall}
        onClick={() => void handleVoiceClick()}
        title={voiceTitle}
        aria-label="Panggilan Suara"
        className={btnBase}
      >
        <Phone className={iconSizeCls} />
        {!compact && (
          <span>
            {isGroup
              ? 'Telepon Grup'
              : isMetaCloud && permStatus === 'GRANTED'
              ? 'Telepon WA'
              : 'Telepon'}
          </span>
        )}
      </button>

      {videoSupported && (
        <button
          type="button"
          disabled={busy || inAnotherCall}
          onClick={() => void handleVideoClick()}
          title={videoTitle}
          aria-label="Video Call"
          className={videoBtnBase}
        >
          <Video className={iconSizeCls} />
          {!compact && <span>{isGroup ? 'Video Grup' : 'Video'}</span>}
        </button>
      )}

      {showMetaMenu && isMetaCloud && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setShowMetaMenu(false)} />
          <div className="absolute right-0 top-full mt-1.5 z-40 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 bg-white shadow-xl p-3 space-y-2.5 text-xs">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900">Panggilan WhatsApp Official</span>
                <span
                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                    permStatus === 'PENDING'
                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                      : permStatus === 'REVOKED' || permStatus === 'EXPIRED'
                      ? 'bg-rose-50 text-rose-700 border-rose-200'
                      : 'bg-slate-50 text-slate-600 border-slate-200'
                  }`}
                >
                  {permStatus === 'PENDING'
                    ? 'Menunggu Izin'
                    : permStatus === 'EXPIRED'
                    ? 'Izin Kedaluwarsa'
                    : permStatus === 'REVOKED'
                    ? 'Izin Ditolak'
                    : 'Perlu Izin'}
                </span>
              </div>
              <p className="text-[11px] text-slate-600 leading-relaxed">
                Untuk menelepon langsung ke aplikasi WhatsApp pelanggan, kirim permintaan izin terlebih dahulu atau gunakan tautan panggilan web.
              </p>
            </div>

            <div className="space-y-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const ok = await requestMetaPermission(conversation.id);
                  if (ok) {
                    setShowMetaMenu(false);
                    void fetchCaps();
                  }
                }}
                className="w-full h-8 px-2.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                <Send className="w-3.5 h-3.5" />
                <span>
                  {permStatus === 'PENDING' ? 'Kirim Ulang Izin Telepon' : 'Minta Izin Telepon WA'}
                </span>
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setShowMetaMenu(false);
                  await startOutboundCall({
                    conversationId: conversation.id,
                    mediaType: 'VOICE',
                    mode: 'WEBRTC_ROOM',
                  });
                }}
                className="w-full h-8 px-2.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-medium inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                <PhoneCall className="w-3.5 h-3.5" />
                <span>Kirim Tautan Panggilan Web</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
