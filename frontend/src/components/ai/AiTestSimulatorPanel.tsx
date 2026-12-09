import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  FileText,
  Image as ImageIcon,
  Paperclip,
  RotateCcw,
  Send,
  User,
  Wrench,
  X,
} from 'lucide-react';
import { AiSimulatorChatTurn, AiTestResult } from '../../types';
import { formatChatMessage } from '../../lib/formatChatMessage';
import { sanitizeSafeUrl } from '../../lib/url';
import { Button } from '../ui/Button';

interface AiTestSimulatorPanelProps {
  testMessage: string;
  onTestMessageChange: (val: string) => void;
  testing: boolean;
  testResult: AiTestResult | null;
  testError: string | null;
  onSubmitTest: (e: React.FormEvent) => void;
  providerLabelFallback: string;
  agentName?: string;
  agentModel?: string;
  enabledToolsCount?: number;
  chatTurns?: AiSimulatorChatTurn[];
  onSendChatTurn?: (payload: {
    text: string;
    imageUrl?: string | null;
    mediaName?: string | null;
    replyToMessageId?: string | null;
    replyToPreview?: string | null;
    customerName: string;
  }) => Promise<void>;
  onClearChat?: () => void;
}

const SAMPLE_PROMPTS = [
  'Halo, produk apa saja yang tersedia dan berapa harganya?',
  'Bagaimana syarat dan kebijakan garansi atau retur?',
  'Bisa kirimkan foto produk atau brosur dari galeri?',
  'Tolong cek riwayat chat saya dan catat saya minat paket Pro.',
  'Tolong hubungkan saya dengan admin / CS manusia.',
];

export const AiTestSimulatorPanel: React.FC<AiTestSimulatorPanelProps> = ({
  testMessage,
  onTestMessageChange,
  testing,
  testResult,
  testError,
  onSubmitTest,
  providerLabelFallback,
  agentName = 'Asisten CRM',
  agentModel = 'local-kb-matcher',
  enabledToolsCount = 0,
  chatTurns = [],
  onSendChatTurn,
  onClearChat,
}) => {
  const [customerName, setCustomerName] = useState('Budi Santoso');
  const [editingCustomer, setEditingCustomer] = useState(false);
  const [attachedImage, setAttachedImage] = useState<string | null>(null);
  const [attachedName, setAttachedName] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<{ id: string; preview: string; sender: string } | null>(
    null
  );
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [previewLightboxUrl, setPreviewLightboxUrl] = useState<string | null>(null);

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [chatTurns.length, testing]);

  useEffect(() => {
    if (!previewLightboxUrl) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreviewLightboxUrl(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewLightboxUrl]);

  const toggleTrace = (turnId: string) => {
    setExpandedTraces((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAttachedImage(reader.result);
        setAttachedName(file.name);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            setAttachedImage(reader.result);
            setAttachedName(file.name || `screenshot-${Date.now()}.png`);
          }
        };
        reader.readAsDataURL(file);
        break;
      }
    }
  };

  const triggerSend = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleanText = testMessage.trim();
    if (!cleanText && !attachedImage) return;
    if (testing) return;

    if (onSendChatTurn) {
      const img = attachedImage;
      const name = attachedName;
      const quote = replyTarget;
      setAttachedImage(null);
      setAttachedName(null);
      setReplyTarget(null);
      onTestMessageChange('');
      await onSendChatTurn({
        text: cleanText || (name ? `[Melampirkan foto: ${name}]` : 'Mohon cek foto ini'),
        imageUrl: img,
        mediaName: name,
        replyToMessageId: quote?.id || null,
        replyToPreview: quote?.preview || null,
        customerName: customerName.trim() || 'Budi Santoso',
      });
    } else if (e) {
      onSubmitTest(e);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void triggerSend();
    }
  };

  // Fallback legacy view if parent doesn't pass chatTurns and only has single testResult
  const effectiveTurns: AiSimulatorChatTurn[] =
    chatTurns.length > 0
      ? chatTurns
      : testResult
        ? [
            {
              id: 'sim_msg_1',
              role: 'assistant',
              content: testResult.reply || '(Tidak ada balasan)',
              timestamp: new Date().toLocaleTimeString('id-ID', {
                hour: '2-digit',
                minute: '2-digit',
              }),
              replyToMessageId: testResult.replyToMessageId,
              replyToPreview: testResult.replyToPreview,
              resultMeta: {
                source: testResult.source,
                providerLabel: testResult.providerLabel,
                model: testResult.model,
                fallbackUsed: testResult.fallbackUsed,
                attempts: testResult.attempts || [],
                toolCalls: testResult.toolCalls || [],
                outboundMedia: testResult.outboundMedia || [],
              },
            },
          ]
        : [];

  return (
    <div className="bg-white rounded-lg border border-gray-200 overflow-hidden flex flex-col shadow-sm">
      {/* Inbox CRM Style Top Header */}
      <div className="px-3 py-2.5 bg-white border-b border-gray-200 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="w-9 h-9 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center font-semibold text-xs shrink-0">
            {(customerName.trim()[0] || 'B').toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {editingCustomer ? (
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  onBlur={() => setEditingCustomer(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setEditingCustomer(false);
                  }}
                  autoFocus
                  aria-label="Nama pelanggan simulasi"
                  className="h-7 px-2 text-xs font-semibold text-gray-900 border border-indigo-300 rounded bg-white"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingCustomer(true)}
                  title="Klik untuk ubah nama pelanggan simulasi"
                  className="text-xs font-semibold text-gray-900 hover:text-indigo-600 truncate"
                >
                  {customerName || 'Budi Santoso'}
                </button>
              )}
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                WA • Simulasi
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-gray-500 mt-0.5">
              <span className="font-mono">+6281234567890</span>
              <span aria-hidden="true">•</span>
              <span className="inline-flex items-center gap-1 text-gray-700 font-medium">
                <Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                <span className="truncate">{agentName}</span>
              </span>
              <span className="font-mono text-gray-500 truncate max-w-[180px]">
                ({agentModel || providerLabelFallback})
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {enabledToolsCount > 0 && (
            <span
              title="Jumlah Tool CRM & Skill yang siap dipanggil oleh AI"
              className="px-2 py-1 rounded bg-gray-100 text-gray-700 text-[11px] font-medium inline-flex items-center gap-1"
            >
              <Wrench className="w-3 h-3 text-gray-500" />
              {enabledToolsCount} Tool
            </span>
          )}
          {effectiveTurns.length > 0 && onClearChat && (
            <button
              type="button"
              onClick={() => {
                setReplyTarget(null);
                setAttachedImage(null);
                setAttachedName(null);
                onClearChat();
              }}
              title="Bersihkan dan mulai ulang simulasi percakapan"
              className="inline-flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded border border-gray-200 bg-white hover:bg-gray-50 text-xs text-gray-700 hover:text-gray-900 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Chat</span>
            </button>
          )}
        </div>
      </div>

      {/* Chat Thread Body: Bot AI on LEFT (items-start), Customer Prompt on RIGHT (items-end) */}
      <div className="bg-slate-50/80 px-3 sm:px-3.5 py-3 space-y-3 min-h-[300px] max-h-[480px] overflow-y-auto">
        <div className="flex justify-center">
          <span className="px-3 py-0.5 rounded-full bg-white border border-gray-200 text-[11px] text-gray-600 shadow-sm">
            Simulasi Chat Pelanggan ↔ {agentName}
          </span>
        </div>

        {effectiveTurns.length === 0 && !testing && (
          <div className="py-8 px-4 text-center space-y-1.5">
            <div className="text-xs font-semibold text-gray-800">
              Mulai Simulasi Obrolan seperti di Inbox CRM
            </div>
            <p className="text-xs text-gray-500 max-w-md mx-auto leading-relaxed">
              Ketik pesan pelanggan di kanan, lampirkan foto untuk menguji analisis visual AI, atau klik salah satu skenario di bawah. Balasan AI akan muncul di sebelah kiri.
            </p>
          </div>
        )}

        {effectiveTurns.map((turn, idx) => {
          const isCustomer = turn.role === 'user';
          const meta = turn.resultMeta;
          const hasTools = Boolean(meta?.toolCalls && meta.toolCalls.length > 0);
          const hasAttempts = Boolean(meta?.attempts && meta.attempts.length > 0);
          const isTraceOpen =
            expandedTraces[turn.id] !== undefined
              ? expandedTraces[turn.id]
              : Boolean(meta?.error);
          const totalDuration =
            meta?.attempts?.reduce((acc, a) => acc + (a.durationMs || 0), 0) || 0;
          const safeUserImageUrl = sanitizeSafeUrl(turn.imageUrl, {
            allowDataMedia: true,
            allowBlob: true,
          });

          return (
            <div
              key={turn.id || idx}
              className={`flex flex-col ${isCustomer ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`group relative max-w-[92%] sm:max-w-[85%] rounded-xl border px-3.5 py-2.5 shadow-sm space-y-1.5 ${
                  isCustomer
                    ? 'bg-indigo-50/90 border-indigo-200 text-gray-900 rounded-tr-sm'
                    : meta?.error
                      ? 'bg-rose-50 border-rose-200 text-rose-900 rounded-tl-sm'
                      : 'bg-white border-gray-200 text-gray-900 rounded-tl-sm'
                }`}
              >
                {/* Bubble Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    {isCustomer ? (
                      <>
                        <span className="inline-flex items-center gap-1 font-semibold text-gray-800">
                          <User className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                          <span>{customerName || 'Pelanggan'}</span>
                        </span>
                        <span className="font-mono text-gray-500">#{turn.id}</span>
                      </>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200/80 text-indigo-800 font-semibold">
                          <Bot className="w-3.5 h-3.5" />
                          <span>Bot AI</span>
                        </span>
                        {meta && (
                          <>
                            <span
                              className={`px-1.5 py-0.5 rounded font-semibold ${
                                meta.fallbackUsed
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-emerald-100 text-emerald-800'
                              }`}
                            >
                              {meta.fallbackUsed ? 'Fallback' : 'Utama'}
                            </span>
                            <span className="font-mono text-gray-600 truncate max-w-[180px]">
                              {meta.model}
                            </span>
                          </>
                        )}
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        setReplyTarget({
                          id: turn.id,
                          preview: turn.content.slice(0, 90),
                          sender: isCustomer ? customerName || 'Pelanggan' : agentName,
                        })
                      }
                      title="Kutip / Reply pesan ini"
                      className="inline-flex items-center gap-1 min-h-[28px] px-2 py-0.5 rounded border border-gray-200 bg-white text-gray-600 hover:text-indigo-700 hover:border-indigo-200 text-[11px] transition-colors"
                    >
                      <CornerUpLeft className="w-3 h-3" />
                      <span>Reply</span>
                    </button>
                  </div>
                </div>

                {/* Quoted Message Preview if replying */}
                {(turn.replyToPreview || turn.replyToMessageId) && (
                  <div className="pl-2.5 py-1 pr-2 rounded bg-slate-100/90 border-l-2 border-indigo-500 text-xs text-gray-700">
                    <div className="font-mono text-[11px] text-indigo-700 font-semibold">
                      Mengutip #{turn.replyToMessageId || 'pesan'}
                    </div>
                    <div className="truncate">{turn.replyToPreview || turn.replyToMessageId}</div>
                  </div>
                )}

                {/* Customer Attached Image */}
                {safeUserImageUrl && (
                  <div className="pt-0.5">
                    <button
                      type="button"
                      onClick={() => setPreviewLightboxUrl(safeUserImageUrl)}
                      aria-label={`Perbesar gambar ${turn.mediaName || 'lampiran'}`}
                      className="block rounded-md overflow-hidden border border-gray-200 bg-gray-50 max-w-[220px]"
                    >
                      <img
                        src={safeUserImageUrl}
                        alt={turn.mediaName || 'Lampiran'}
                        className="max-h-44 w-auto object-cover"
                      />
                    </button>
                    {turn.mediaName && (
                      <div className="text-[11px] font-mono text-gray-500 mt-0.5 truncate max-w-[220px]">
                        {turn.mediaName}
                      </div>
                    )}
                  </div>
                )}

                {/* Rich Formatted Message Content (Markdown + WhatsApp) */}
                <div className="text-[13px] sm:text-sm leading-relaxed whitespace-pre-wrap break-words text-gray-900">
                  {formatChatMessage(turn.content)}
                </div>

                {/* AI Outbound Media Sent via crm_send_media (Flat container, no nested cards) */}
                {meta?.outboundMedia && meta.outboundMedia.length > 0 && (
                  <div className="mt-1.5 rounded-md bg-slate-50/90 divide-y divide-gray-200/80 overflow-hidden">
                    {meta.outboundMedia.map((media, mIdx) => {
                      const safeMediaUrl = sanitizeSafeUrl(media.mediaUrl, {
                        allowDataMedia: true,
                        allowBlob: true,
                      });
                      return (
                        <div
                          key={`${media.mediaUrl}-${mIdx}`}
                          className="px-2.5 py-2 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] text-indigo-700 font-medium">
                            <span className="inline-flex items-center gap-1.5 min-w-0">
                              {media.mediaType === 'image' ? (
                                <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                              ) : (
                                <FileText className="w-3.5 h-3.5 shrink-0" />
                              )}
                              <span className="shrink-0">Dikirim oleh AI:</span>
                              <span className="font-mono truncate">{media.fileName}</span>
                            </span>
                            {safeMediaUrl && (
                              <a
                                href={safeMediaUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline hover:text-indigo-900 shrink-0"
                              >
                                Buka
                              </a>
                            )}
                          </div>
                          {media.mediaType === 'image' && safeMediaUrl && (
                            <button
                              type="button"
                              onClick={() => setPreviewLightboxUrl(safeMediaUrl)}
                              aria-label={`Perbesar gambar ${media.fileName}`}
                              className="block rounded overflow-hidden border border-gray-200 max-w-[220px]"
                            >
                              <img
                                src={safeMediaUrl}
                                alt={media.fileName}
                                className="max-h-40 w-auto object-cover"
                              />
                            </button>
                          )}
                          {media.caption && (
                            <div className="text-xs text-gray-700">{media.caption}</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Footer Timestamp & Diagnostic Trace Toggle */}
                <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
                  <div className="flex items-center gap-2">
                    {!isCustomer && (hasTools || hasAttempts) && (
                      <button
                        type="button"
                        onClick={() => toggleTrace(turn.id)}
                        className="inline-flex items-center gap-1 min-h-[28px] px-2 py-0.5 rounded-md hover:bg-slate-100 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 transition-colors"
                      >
                        {isTraceOpen ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {hasTools ? `${meta?.toolCalls?.length} Tool Dipanggil` : 'Jejak Model'}
                        </span>
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 font-mono tabular-nums">
                    {totalDuration > 0 && <span>{totalDuration}ms •</span>}
                    <span>{turn.timestamp}</span>
                    {isCustomer && (
                      <CheckCheck className="w-3.5 h-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                    )}
                  </div>
                </div>

                {/* Expandable Tool Calls & Model Execution Trace (Flat divided rows inside subtle section) */}
                {!isCustomer && isTraceOpen && (hasTools || hasAttempts) && (
                  <div className="mt-1.5 pt-2 border-t border-gray-200/80 space-y-2.5 text-xs">
                    {hasTools && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold text-gray-700">
                          Tool Dipanggil ({meta?.toolCalls?.length})
                        </div>
                        <div className="rounded-md bg-slate-50/90 divide-y divide-gray-200/80">
                          {meta?.toolCalls?.map((tc, tIdx) => (
                            <div
                              key={`${tc.toolName}-${tIdx}`}
                              className="px-2.5 py-2 space-y-1"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[11px] font-semibold ${
                                      tc.source === 'MCP'
                                        ? 'bg-indigo-100 text-indigo-800'
                                        : 'bg-emerald-100 text-emerald-800'
                                    }`}
                                  >
                                    {tc.source}
                                  </span>
                                  <span className="font-mono font-medium text-gray-900 text-[11px] break-all">
                                    {tc.toolName}
                                  </span>
                                  {tc.serverName && (
                                    <span className="text-[11px] text-gray-500">
                                      ({tc.serverName})
                                    </span>
                                  )}
                                </div>
                                <span className="font-mono text-[11px] text-gray-500 shrink-0">
                                  {tc.durationMs}ms
                                </span>
                              </div>
                              <p className="text-[11px] text-gray-600 whitespace-pre-wrap break-words">
                                {tc.summary}
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {hasAttempts && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold text-gray-700">
                          Jejak Eksekusi Model
                        </div>
                        <div className="rounded-md bg-slate-50/90 divide-y divide-gray-200/80">
                          {meta?.attempts.map((att, aIdx) => (
                            <div
                              key={`${att.slotId}-${aIdx}`}
                              className="flex flex-wrap items-baseline justify-between gap-2 text-[11px] px-2.5 py-1.5"
                            >
                              <div className="min-w-0">
                                <span
                                  className={`font-semibold ${
                                    att.ok ? 'text-emerald-700' : 'text-rose-700'
                                  }`}
                                >
                                  {att.ok ? 'OK' : 'GAGAL'}
                                </span>{' '}
                                <span className="text-gray-800">{att.slotLabel}</span> •{' '}
                                <span className="font-medium text-gray-700">{att.providerLabel}</span> (
                                <span className="font-mono text-gray-600">{att.model}</span>)
                                {!att.ok && att.error ? (
                                  <span className="text-rose-700">: {att.error}</span>
                                ) : null}
                              </div>
                              <span className="font-mono text-gray-500 shrink-0">
                                {att.durationMs}ms
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {testing && (
          <div className="flex flex-col items-start">
            <div className="rounded-xl rounded-tl-sm border border-gray-200 bg-white px-3.5 py-2.5 text-xs text-gray-700 shadow-sm flex items-center gap-2">
              <Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
              <span
                className="w-3.5 h-3.5 rounded-full border-2 border-indigo-600 border-t-transparent animate-spin shrink-0"
                aria-hidden="true"
              />
              <span>{agentName} sedang menyusun balasan &amp; memeriksa tool...</span>
            </div>
          </div>
        )}

        {testError && effectiveTurns.length === 0 && (
          <div className="p-2.5 rounded border border-rose-200 bg-rose-50 text-xs text-rose-800 whitespace-pre-wrap">
            {testError}
          </div>
        )}

        <div ref={threadEndRef} />
      </div>

      {/* Quick Scenario Prompts Bar */}
      <div className="px-3 py-2 bg-gray-50 border-t border-gray-200 flex items-center gap-1.5 overflow-x-auto">
        <span className="text-[11px] font-semibold text-gray-600 shrink-0">Skenario:</span>
        {SAMPLE_PROMPTS.map((sample) => (
          <button
            key={sample}
            type="button"
            onClick={() => onTestMessageChange(sample)}
            className="min-h-[32px] px-2.5 py-1 rounded-md border border-gray-200 bg-white hover:bg-indigo-50 hover:border-indigo-200 text-xs text-gray-700 whitespace-nowrap transition-colors shrink-0"
          >
            {sample}
          </button>
        ))}
      </div>

      {/* Inbox CRM Style Composer Footer */}
      <form onSubmit={(e) => void triggerSend(e)} className="p-3 bg-white border-t border-gray-200 space-y-2.5">
        {/* Quoted Reply Banner */}
        {replyTarget && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-indigo-50/70 border-l-2 border-indigo-600 text-xs">
            <div className="min-w-0">
              <div className="font-semibold text-indigo-800">
                Membalas {replyTarget.sender} <span className="font-mono">(#{replyTarget.id})</span>
              </div>
              <div className="text-gray-600 truncate">{replyTarget.preview}</div>
            </div>
            <button
              type="button"
              onClick={() => setReplyTarget(null)}
              aria-label="Tutup kutipan balasan"
              title="Tutup kutipan balasan"
              className="p-1.5 text-gray-500 hover:text-gray-800 rounded"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Attached Photo Preview Banner */}
        {attachedImage && (
          <div className="flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded border border-gray-200 bg-gray-50">
            <div className="flex items-center gap-2 min-w-0">
              <img
                src={attachedImage}
                alt={attachedName || 'Preview'}
                className="w-10 h-10 rounded object-cover border border-gray-200 shrink-0"
              />
              <div className="min-w-0">
                <div className="text-xs font-medium text-gray-800 truncate">
                  {attachedName || 'foto-pelanggan.jpg'}
                </div>
                <div className="text-[11px] text-emerald-700">
                  Siap dikirim untuk dianalisis oleh AI Vision
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setAttachedImage(null);
                setAttachedName(null);
              }}
              aria-label="Hapus lampiran foto"
              title="Hapus lampiran foto"
              className="p-1.5 text-gray-500 hover:text-rose-600 rounded"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <textarea
          rows={2}
          placeholder="Balas sebagai pelanggan (tempel/lampirkan foto, Enter kirim, Shift+Enter baris baru)..."
          value={testMessage}
          onChange={(e) => onTestMessageChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          className="w-full px-3 py-2 bg-gray-50/70 focus:bg-white border border-gray-200 rounded-md text-base sm:text-sm resize-none focus:outline-none focus:border-indigo-400"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleFileChange}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Lampirkan foto / screenshot pelanggan untuk diuji"
              className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-md border border-gray-200 bg-white hover:bg-gray-50 text-xs font-medium text-gray-700"
            >
              <Paperclip className="w-4 h-4 text-gray-500" />
              <span>Lampirkan Foto</span>
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="hidden sm:inline text-[11px] text-gray-500">
              Enter kirim • Shift+Enter baris baru
            </span>
            <Button
              type="submit"
              variant="primary"
              size="md"
              className="min-h-[40px]"
              isLoading={testing}
              leftIcon={<Send className="w-3.5 h-3.5" />}
            >
              Kirim
            </Button>
          </div>
        </div>
      </form>

      {/* Lightbox Modal for Inspecting Customer / AI Images */}
      {previewLightboxUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pratinjau Media"
          onClick={() => setPreviewLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-3xl max-h-[85vh]"
          >
            <button
              type="button"
              onClick={() => setPreviewLightboxUrl(null)}
              aria-label="Tutup pratinjau gambar"
              title="Tutup pratinjau gambar"
              className="absolute -top-3 -right-3 w-9 h-9 rounded-full bg-white text-gray-900 shadow-md flex items-center justify-center hover:bg-gray-100"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={previewLightboxUrl}
              alt="Preview Media"
              className="max-h-[80vh] max-w-full rounded-lg object-contain bg-white"
            />
          </div>
        </div>
      )}
    </div>
  );
};
