import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Maximize2,
  Mic,
  Phone,
  RefreshCw,
  Video,
} from 'lucide-react';
import api from '../../services/api';
import { subscribeLiveEvent } from '../../services/liveEvents';
import { sanitizeSafeUrl } from '../../lib/url';
import type { Conversation, ConversationMediaAssetItem } from '../../types';

interface ConversationMediaAssetsPanelProps {
  conversation: Conversation;
  resolveMediaUrl: (url?: string | null) => string;
  onPreviewLightbox: (media: { url: string; name: string; type: 'image' | 'video' }) => void;
  onJumpToAssetMessage: (conversationId: string, messageId: string) => void;
}

const FILTER_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'Semua' },
  { id: 'recording', label: 'Rekaman' },
  { id: 'video', label: 'Video' },
  { id: 'image', label: 'Foto' },
  { id: 'audio', label: 'Audio' },
  { id: 'document', label: 'Dokumen' },
];

function formatDuration(sec?: number | null): string {
  if (!sec || sec <= 0) return '00:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const ConversationMediaAssetsPanel: React.FC<ConversationMediaAssetsPanelProps> = ({
  conversation,
  resolveMediaUrl,
  onPreviewLightbox,
  onJumpToAssetMessage,
}) => {
  const [scope, setScope] = useState<'conversation' | 'session'>('conversation');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [items, setItems] = useState<ConversationMediaAssetItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchReqSeqRef = useRef(0);

  const sessionLabel =
    conversation.wahaSession ||
    conversation.channelAccountName ||
    String(conversation.channel || 'WHATSAPP').toUpperCase();

  const fetchAssets = useCallback(async () => {
    if (!conversation.id) return;
    const reqId = ++fetchReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.listConversationMediaAssets({
        scope,
        conversationId: conversation.id,
        channel: conversation.channel,
        wahaSession: conversation.wahaSession || undefined,
        channelAccountId: conversation.channelAccountId || undefined,
        type: typeFilter,
        limit: 120,
      });
      if (fetchReqSeqRef.current !== reqId) return;
      setItems(data.items || []);
    } catch (err: any) {
      if (fetchReqSeqRef.current !== reqId) return;
      setError(err?.response?.data?.error || 'Gagal memuat daftar aset media.');
    } finally {
      if (fetchReqSeqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [
    conversation.id,
    conversation.channel,
    conversation.wahaSession,
    conversation.channelAccountId,
    scope,
    typeFilter,
  ]);

  useEffect(() => {
    void fetchAssets();
  }, [fetchAssets]);

  useEffect(() => {
    const unsubConv = subscribeLiveEvent('conversations:update', (evt) => {
      const cid = evt?.data?.conversationId || evt?.conversationId;
      if (scope === 'session' || cid === conversation.id) {
        void fetchAssets();
      }
    });
    const unsubCall = subscribeLiveEvent('calls:update', (evt) => {
      const action = evt?.data?.action || evt?.action;
      if (action === 'recording_saved') {
        void fetchAssets();
      }
    });
    return () => {
      unsubConv();
      unsubCall();
    };
  }, [conversation.id, scope, fetchAssets]);

  return (
    <div className="flex flex-col flex-1 min-h-0 space-y-2.5">
      {/* Scope Tabs: Percakapan Ini vs Sesi Channel */}
      <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-gray-100 border border-gray-200">
        <button
          type="button"
          onClick={() => setScope('conversation')}
          className={`h-7 px-2 rounded-md text-[11px] font-semibold transition-colors truncate ${
            scope === 'conversation'
              ? 'bg-white text-indigo-700 shadow-sm border border-gray-200/80'
              : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          Percakapan Ini
        </button>
        <button
          type="button"
          onClick={() => setScope('session')}
          title={`Lihat seluruh media dari sesi ${sessionLabel}`}
          className={`h-7 px-2 rounded-md text-[11px] font-semibold transition-colors truncate ${
            scope === 'session'
              ? 'bg-white text-indigo-700 shadow-sm border border-gray-200/80'
              : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          Sesi Channel
        </button>
      </div>

      {/* Active session indicator + refresh */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="text-[10px] text-gray-500 truncate">
          {scope === 'conversation'
            ? `Media obrolan ini (${items.length})`
            : `Sesi: ${sessionLabel} (${items.length})`}
        </span>
        <button
          type="button"
          onClick={() => void fetchAssets()}
          disabled={loading}
          title="Muat ulang daftar aset media"
          className="h-6 px-1.5 rounded border border-gray-200 bg-white hover:bg-gray-50 text-[10px] text-gray-600 inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          <span>Segarkan</span>
        </button>
      </div>

      {/* Category Filter Pills */}
      <div className="flex flex-wrap gap-1">
        {FILTER_OPTIONS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => setTypeFilter(opt.id)}
            className={`px-2 py-1 rounded-md text-[10px] font-medium border transition-colors ${
              typeFilter === opt.id
                ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Content List */}
      <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pr-0.5">
        {loading && items.length === 0 ? (
          <div className="py-10 text-center text-xs text-gray-400">
            Memuat aset media...
          </div>
        ) : error ? (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 space-y-1.5">
            <p>{error}</p>
            <button
              type="button"
              onClick={() => void fetchAssets()}
              className="text-[11px] font-semibold underline"
            >
              Coba lagi
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="py-10 px-3 text-center border border-dashed border-gray-200 rounded-lg bg-gray-50/60 space-y-1">
            <ImageIcon className="w-6 h-6 text-gray-300 mx-auto" />
            <p className="text-xs font-medium text-gray-600">Belum ada aset media</p>
            <p className="text-[11px] text-gray-400">
              {typeFilter === 'recording'
                ? 'Rekaman telepon dan video call yang disimpan akan tampil di sini.'
                : 'Foto, video, audio, dokumen, dan rekaman panggilan akan muncul di sini.'}
            </p>
          </div>
        ) : (
          items.map((item) => {
            const url = resolveMediaUrl(item.mediaUrl);
            const dateStr = new Date(item.createdAt).toLocaleString('id-ID', {
              day: '2-digit',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            });
            const isVideoAsset =
              item.assetCategory === 'video' ||
              (item.isCallRecording && item.recordingMediaKind === 'video');

            return (
              <div
                key={item.id}
                className="rounded-lg border border-gray-200 bg-white p-2.5 space-y-2 hover:border-gray-300 transition-colors"
              >
                {/* Header Metadata */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      {item.isCallRecording ? (
                        item.recordingMediaKind === 'video' ? (
                          <Video className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                        ) : (
                          <Phone className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        )
                      ) : item.assetCategory === 'image' ? (
                        <ImageIcon className="w-3.5 h-3.5 text-sky-600 shrink-0" />
                      ) : item.assetCategory === 'video' ? (
                        <Film className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      ) : item.assetCategory === 'audio' ? (
                        <Mic className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                      )}

                      <span className="text-[11px] font-semibold text-gray-800 truncate">
                        {item.isCallRecording
                          ? item.recordingMediaKind === 'video'
                            ? 'Rekaman Video Call'
                            : 'Rekaman Telepon'
                          : item.mediaName || 'Lampiran Media'}
                      </span>

                      {item.isCallRecording && item.callDurationSec ? (
                        <span className="text-[10px] font-mono px-1.5 py-0 rounded bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                          {formatDuration(item.callDurationSec)}
                        </span>
                      ) : null}
                    </div>

                    <div className="text-[10px] text-gray-500 truncate mt-0.5 flex items-center gap-1.5">
                      {scope === 'session' && (
                        <span className="font-medium text-indigo-700 truncate">
                          {item.contactName}
                        </span>
                      )}
                      {item.isCallRecording && item.evaluated && (
                        <span className="px-1 py-0 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[9px] font-medium shrink-0">
                          Penilaian Sesi
                        </span>
                      )}
                      <span className="font-mono shrink-0">{dateStr}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => onJumpToAssetMessage(item.conversationId, item.id)}
                      title={
                        scope === 'session' && item.conversationId !== conversation.id
                          ? 'Buka percakapan & sorot di linimasa'
                          : 'Sorot di linimasa chat'
                      }
                      className="h-6 px-1.5 rounded border border-gray-200 bg-white hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200 text-[10px] font-medium text-gray-600 inline-flex items-center gap-0.5 transition-colors"
                    >
                      <ArrowUpRight className="w-3 h-3" />
                      <span>Chat</span>
                    </button>
                    {sanitizeSafeUrl(url, { allowDataMedia: true, allowBlob: true }) && (
                      <a
                        href={sanitizeSafeUrl(url, { allowDataMedia: true, allowBlob: true })!}
                        download={item.mediaName || `aset-${item.id}`}
                        aria-label={`Unduh ${item.mediaName || 'file'}`}
                        title="Unduh file"
                        className="h-6 w-6 rounded border border-gray-200 bg-white hover:bg-gray-50 text-gray-600 inline-flex items-center justify-center transition-colors"
                      >
                        <Download className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                </div>

                {/* Inline Preview / Player */}
                {item.assetCategory === 'image' && (
                  <button
                    type="button"
                    onClick={() =>
                      onPreviewLightbox({
                        url,
                        name: item.mediaName || 'Foto',
                        type: 'image',
                      })
                    }
                    className="block w-full rounded overflow-hidden border border-gray-200 bg-slate-50 cursor-pointer hover:opacity-95"
                  >
                    <img
                      src={url}
                      alt={item.mediaName || 'Foto'}
                      loading="lazy"
                      className="w-full max-h-40 object-cover"
                    />
                  </button>
                )}

                {isVideoAsset && (
                  <div className="relative rounded overflow-hidden border border-gray-200 bg-slate-950 flex justify-center">
                    <video
                      src={url}
                      controls
                      playsInline
                      preload="metadata"
                      className="w-auto max-w-full max-h-60 object-contain"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        onPreviewLightbox({
                          url,
                          name: item.mediaName || 'Rekaman Video',
                          type: 'video',
                        })
                      }
                      aria-label="Perbesar Video"
                      title="Perbesar Video"
                      className="absolute top-1.5 right-1.5 h-6 px-1.5 rounded bg-black/70 hover:bg-black/85 text-white text-[10px] font-medium inline-flex items-center gap-1"
                    >
                      <Maximize2 className="w-3 h-3" />
                    </button>
                  </div>
                )}

                {(item.assetCategory === 'audio' ||
                  (item.isCallRecording && item.recordingMediaKind !== 'video')) && (
                  <audio
                    src={url}
                    controls
                    preload="metadata"
                    className="w-full h-8"
                  />
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
