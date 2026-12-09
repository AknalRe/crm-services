import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  Send,
  Calendar,
  Clock,
  Eye,
  Sliders,
  Info,
  Check,
  Search,
  X,
  ChevronDown,
  ChevronRight,
  Paperclip,
  Image as ImageIcon,
  FolderOpen,
  ExternalLink,
} from 'lucide-react';
import api from '../services/api';
import { subscribeLiveEvent } from '../services/liveEvents';
import { hasPerm } from '../lib/permissions';
import { sanitizeSafeUrl } from '../lib/url';
import {
  AuthStatus,
  Campaign,
  ChannelAccount,
  Contact,
  CampaignRecipient,
  LicenseInfo,
  MessageTemplateItem,
  OmnichannelType,
  WahaSessionItem,
} from '../types';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { useToast } from '../components/ui/ToastProvider';
import { LoadingState, EmptyState, ErrorState } from '../components/ui/StateBlocks';
import { TablePagination } from '../components/ui/Pagination';
import { MediaLibraryPickerModal } from '../components/ui/MediaLibraryPickerModal';

interface BroadcastsProps {
  currentUser?: AuthStatus['user'] | null;
  initialContactIds?: string[];
  licenseInfo?: LicenseInfo | null;
}

export const Broadcasts: React.FC<BroadcastsProps> = ({
  currentUser,
  initialContactIds,
  licenseInfo,
}) => {
  const toast = useToast();
  const canSendBroadcast = hasPerm(currentUser, 'broadcasts.send');
  const [activeTab, setActiveTab] = useState<'create' | 'history'>(() =>
    hasPerm(currentUser, 'broadcasts.send') ? 'create' : 'history'
  );
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historySearch, setHistorySearch] = useState('');
  const [historyStatusFilter, setHistoryStatusFilter] = useState('ALL');
  const [historyPage, setHistoryPage] = useState(1);
  const [historyLimit, setHistoryLimit] = useState(25);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyTotalPages, setHistoryTotalPages] = useState(1);
  const [manualContactSearch, setManualContactSearch] = useState('');
  const [allContacts, setAllContacts] = useState<Contact[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [wahaSessions, setWahaSessions] = useState<WahaSessionItem[]>([]);
  const [selectedSession, setSelectedSession] = useState<string>('');
  const [channel, setChannel] = useState<OmnichannelType>('WHATSAPP');
  const [channelAccounts, setChannelAccounts] = useState<ChannelAccount[]>([]);
  const [channelAccountId, setChannelAccountId] = useState<string>('');
  const [messageTemplates, setMessageTemplates] = useState<MessageTemplateItem[]>([]);

  const [title, setTitle] = useState('');
  const [broadcastType, setBroadcastType] = useState<'IMMEDIATE' | 'SCHEDULED'>('IMMEDIATE');
  const [scheduledAt, setScheduledAt] = useState('');
  const [recipientMode, setRecipientMode] = useState<'ALL' | 'TAGS' | 'MANUAL'>('ALL');
  const [selectedTag, setSelectedTag] = useState('');
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>(initialContactIds || []);
  const [messageTemplate, setMessageTemplate] = useState(
    'Halo {nama_panggilan}, kami ingin menginformasikan penawaran terbaru untuk Anda.'
  );

  const [delaySeconds, setDelaySeconds] = useState(5);
  const [intervalSeconds, setIntervalSeconds] = useState(30);
  const [batchSize, setBatchSize] = useState(10);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Attached Campaign Media
  const [attachedMedia, setAttachedMedia] = useState<{
    url: string;
    type: string;
    name: string;
  } | null>(null);
  const [showMediaPickerModal, setShowMediaPickerModal] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleLocalFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 25 * 1024 * 1024) {
      toast.error('Ukuran berkas maksimal 25 MB.');
      e.target.value = '';
      return;
    }

    setUploadingMedia(true);
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64Data = String(reader.result || '');
          const res = await api.uploadMedia({
            fileName: file.name,
            mimeType: file.type || 'application/octet-stream',
            base64: base64Data,
            source: 'BROADCAST',
          });
          const resolvedType = file.type.startsWith('image/')
            ? 'image'
            : file.type.startsWith('video/')
            ? 'video'
            : file.type.startsWith('audio/')
            ? 'audio'
            : 'document';
          setAttachedMedia({
            url: res.url || res.relativeUrl,
            type: resolvedType,
            name: file.name,
          });
          toast.success(`Media "${file.name}" berhasil dilampirkan ke siaran.`);
        } catch (uploadErr: any) {
          toast.error(uploadErr?.response?.data?.error || 'Gagal mengunggah berkas media');
        } finally {
          setUploadingMedia(false);
          if (fileInputRef.current) fileInputRef.current.value = '';
        }
      };
      reader.onerror = () => {
        setUploadingMedia(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
        toast.error('Gagal membaca berkas media.');
      };
      reader.readAsDataURL(file);
    } catch {
      setUploadingMedia(false);
      toast.error('Gagal membaca berkas');
    }
  };

  const [selectedCampaign, setSelectedCampaign] = useState<(Campaign & { recipients: CampaignRecipient[] }) | null>(null);
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [showMobileSafety, setShowMobileSafety] = useState(false);
  const [showMobilePreview, setShowMobilePreview] = useState(false);

  const loadContactsAndTags = useCallback(async () => {
    try {
      const [res, tags] = await Promise.all([
        api.getContacts({ limit: 10000 }),
        api.getContactTags(),
      ]);
      setAllContacts(res.data || []);
      setAvailableTags(tags || []);
    } catch (err) {
      console.error('Failed to load contacts:', err);
    }
  }, []);

  const loadCampaigns = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getCampaignsPaged({
        search: historySearch || undefined,
        status: historyStatusFilter !== 'ALL' ? historyStatusFilter : undefined,
        page: historyPage,
        limit: historyLimit,
      });
      setCampaigns(res.data);
      setHistoryTotal(res.pagination.total);
      setHistoryTotalPages(res.pagination.totalPages);
      if (res.data.length === 0 && historyPage > 1 && res.pagination.total > 0) {
        setHistoryPage(Math.max(1, res.pagination.totalPages));
      }
      setHistoryError(null);
    } catch (err: any) {
      setHistoryError(err.response?.data?.error || err.message || 'Gagal memuat riwayat siaran');
    } finally {
      setLoading(false);
    }
  }, [historySearch, historyStatusFilter, historyPage, historyLimit]);

  useEffect(() => {
    loadContactsAndTags();
    loadCampaigns();
    api
      .getWahaSessions()
      .then((res) => {
        const list = res.sessions || [];
        setWahaSessions(list);
        const workingCount = list.filter((s) => s.status === 'WORKING').length;
        setSelectedSession(workingCount > 1 ? '__ALL_ACTIVE__' : res.activeSession || '');
      })
      .catch(() => {});
    api
      .getChannels()
      .then((list) => setChannelAccounts(list || []))
      .catch(() => {});
    api
      .getMessageTemplates({ activeOnly: true })
      .then((tpls) => setMessageTemplates(tpls || []))
      .catch(() => {});

    const unsub = subscribeLiveEvent('tracking:update', () => {
      void loadCampaigns();
    });
    return unsub;
  }, [loadContactsAndTags, loadCampaigns]);

  useEffect(() => {
    if (initialContactIds && initialContactIds.length > 0) {
      setRecipientMode('MANUAL');
      setSelectedContactIds(initialContactIds);
    }
  }, [initialContactIds]);

  const insertVariable = (variable: string) => {
    setMessageTemplate((prev) => prev + variable);
  };

  const sampleContact = allContacts.find((c) =>
    selectedContactIds.length > 0 ? selectedContactIds.includes(c.id) : true
  ) || {
    nama_lengkap: 'Budi Santoso',
    nama_panggilan: 'Budi',
    nomor_whatsapp: '628123456789',
    alamat: 'Jakarta Selatan',
  };

  const previewMessage = messageTemplate
    .replace(/{nama_lengkap}/gi, sampleContact.nama_lengkap)
    .replace(/{nama_panggilan}/gi, sampleContact.nama_panggilan || 'Budi')
    .replace(/{alamat}/gi, sampleContact.alamat || 'Alamat Anda')
    .replace(/{nomor_whatsapp}/gi, sampleContact.nomor_whatsapp);

  let targetCount = allContacts.length;
  if (recipientMode === 'MANUAL') {
    targetCount = selectedContactIds.length;
  } else if (recipientMode === 'TAGS' && selectedTag) {
    targetCount = allContacts.filter((c) => {
      const tagsList = Array.isArray(c.tags)
        ? c.tags
        : String(c.tags || '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
      return tagsList.includes(selectedTag);
    }).length;
  } else if (recipientMode === 'TAGS' && !selectedTag) {
    targetCount = 0;
  }

  const estimatedSeconds =
    targetCount * delaySeconds + Math.floor(targetCount / Math.max(1, batchSize)) * intervalSeconds;
  const estimatedMinutes = Math.ceil(estimatedSeconds / 60);

  const handleSubmitCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    if (!title.trim() || !messageTemplate.trim()) {
      toast.warning('Judul dan pesan siaran wajib diisi.');
      return;
    }

    if (recipientMode === 'MANUAL' && selectedContactIds.length === 0) {
      toast.warning('Pilih minimal satu kontak pelanggan.');
      return;
    }

    if (recipientMode === 'TAGS' && !selectedTag) {
      toast.warning('Pilih tag segmen terlebih dahulu.');
      return;
    }

    if (broadcastType === 'SCHEDULED' && !scheduledAt) {
      toast.warning('Tentukan tanggal dan jam untuk siaran terjadwal.');
      return;
    }

    setIsSubmitting(true);
    try {
      await api.createCampaign({
        title: title.trim(),
        messageTemplate,
        mediaUrl: attachedMedia?.url || null,
        mediaType: attachedMedia?.type || null,
        mediaName: attachedMedia?.name || null,
        type: broadcastType,
        scheduledAt: broadcastType === 'SCHEDULED' ? scheduledAt : null,
        delaySeconds,
        intervalSeconds,
        batchSize,
        contactIds: recipientMode === 'MANUAL' ? selectedContactIds : undefined,
        filterTags: recipientMode === 'TAGS' && selectedTag ? [selectedTag] : undefined,
        channel,
        channelAccountId: channel === 'WHATSAPP' ? null : channelAccountId || null,
        sessionName: channel === 'WHATSAPP' ? selectedSession || undefined : undefined,
      });

      toast.success(
        broadcastType === 'SCHEDULED'
          ? 'Siaran berhasil dijadwalkan.'
          : 'Siaran langsung mulai diproses di antrean.'
      );

      setTitle('');
      setAttachedMedia(null);
      setActiveTab('history');
      loadCampaigns();
    } catch (err: any) {
      toast.error(err.response?.data?.error || err.message || 'Gagal membuat kampanye');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmCancel = async () => {
    if (!cancelTargetId || cancelling) return;
    setCancelling(true);
    try {
      await api.cancelCampaign(cancelTargetId);
      toast.info('Kampanye siaran dibatalkan.');
      setCancelTargetId(null);
      loadCampaigns();
    } catch (err: any) {
      toast.error(err.response?.data?.error || 'Gagal membatalkan kampanye');
    } finally {
      setCancelling(false);
    }
  };

  const handleOpenDetail = async (id: string) => {
    setLoadingDetail(true);
    setIsDetailOpen(true);
    setSelectedCampaign(null);
    try {
      const data = await api.getCampaign(id);
      setSelectedCampaign(data);
    } catch (err: any) {
      toast.error(err.response?.data?.error || 'Gagal memuat detail kampanye');
      setIsDetailOpen(false);
    } finally {
      setLoadingDetail(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Navigation Tabs */}
      <div className="flex border-b border-gray-200 gap-4 sm:gap-6 overflow-x-auto">
        {canSendBroadcast && (
          <button
            type="button"
            onClick={() => setActiveTab('create')}
            className={`pb-3 text-[13px] font-semibold flex items-center gap-2 border-b-2 whitespace-nowrap shrink-0 transition-colors ${
              activeTab === 'create'
                ? 'border-indigo-600 text-indigo-600'
                : 'border-transparent text-gray-500 hover:text-gray-900'
            }`}
          >
            <Send className="w-4 h-4 shrink-0" />
            <span>Buat Siaran Baru</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            setActiveTab('history');
            loadCampaigns();
          }}
          className={`pb-3 text-[13px] font-semibold flex items-center gap-2 border-b-2 whitespace-nowrap shrink-0 transition-colors ${
            activeTab === 'history'
              ? 'border-indigo-600 text-indigo-600'
              : 'border-transparent text-gray-500 hover:text-gray-900'
          }`}
        >
          <Clock className="w-4 h-4 shrink-0" />
          <span>Riwayat &amp; Progres Siaran</span>
        </button>
      </div>

      {activeTab === 'create' ? (
        <form onSubmit={handleSubmitCampaign} className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-5">
          <div className="lg:col-span-2 space-y-4 sm:space-y-5">
            {/* 1. Type & Title */}
            <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3.5 sm:space-y-4">
              <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-2">
                <span className="w-5 h-5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs flex items-center justify-center font-bold">
                  1
                </span>
                <span>Tipe &amp; Judul Kampanye</span>
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setBroadcastType('IMMEDIATE')}
                  className={`p-3.5 rounded-lg border text-left transition-colors ${
                    broadcastType === 'IMMEDIATE'
                      ? 'border-indigo-600 bg-indigo-50/40 text-gray-900'
                      : 'border-gray-200 hover:border-gray-300 text-gray-600 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-xs flex items-center gap-1.5 text-gray-900">
                      <Send className="w-3.5 h-3.5 text-indigo-600" /> Siaran Langsung
                    </span>
                    {broadcastType === 'IMMEDIATE' && <Check className="w-4 h-4 text-indigo-600" />}
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Kirim pesan segera secara berurutan dengan jeda pengiriman.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setBroadcastType('SCHEDULED')}
                  className={`p-3.5 rounded-lg border text-left transition-colors ${
                    broadcastType === 'SCHEDULED'
                      ? 'border-indigo-600 bg-indigo-50/40 text-gray-900'
                      : 'border-gray-200 hover:border-gray-300 text-gray-600 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-xs flex items-center gap-1.5 text-gray-900">
                      <Calendar className="w-3.5 h-3.5 text-blue-600" /> Siaran Terjadwal
                    </span>
                    {broadcastType === 'SCHEDULED' && <Check className="w-4 h-4 text-indigo-600" />}
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Tentukan tanggal dan jam tertentu untuk pengiriman otomatis.
                  </p>
                </button>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Judul Kampanye <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="Contoh: Promo Akhir Bulan / Pengumuman Layanan"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] focus:outline-none focus:border-indigo-500"
                />
              </div>

              {broadcastType === 'SCHEDULED' && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">
                    Tanggal &amp; Jam Kirim <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="datetime-local"
                    required
                    value={scheduledAt}
                    onChange={(e) => setScheduledAt(e.target.value)}
                    className="w-full sm:w-auto h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">
                    Channel Pengirim
                  </label>
                  <select
                    value={channel}
                    onChange={(e) => {
                      const nextCh = e.target.value as OmnichannelType;
                      setChannel(nextCh);
                      const matching = channelAccounts.filter(
                        (a) => a.channel === nextCh && a.isActive
                      );
                      setChannelAccountId(matching[0]?.id || '');
                    }}
                    className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] focus:outline-none focus:border-indigo-500"
                  >
                    <option value="WHATSAPP">WhatsApp (WAHA)</option>
                    <option value="TELEGRAM">Telegram Bot</option>
                    <option value="INSTAGRAM">Instagram DM</option>
                    <option value="FACEBOOK">Facebook Messenger</option>
                    <option value="THREADS">Threads</option>
                  </select>
                </div>

                {channel === 'WHATSAPP' && licenseInfo?.features?.multiSession && wahaSessions.length > 1 && (
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">
                      Sesi WhatsApp Pengirim
                    </label>
                    <select
                      value={selectedSession}
                      onChange={(e) => setSelectedSession(e.target.value)}
                      className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] font-mono focus:outline-none focus:border-indigo-500"
                    >
                      {wahaSessions.filter((s) => s.status === 'WORKING').length > 1 && (
                        <option value="__ALL_ACTIVE__">
                          Semua Sesi Aktif (Rotasi Otomatis •{' '}
                          {wahaSessions.filter((s) => s.status === 'WORKING').length} sesi)
                        </option>
                      )}
                      {wahaSessions.map((s) => (
                        <option key={s.name} value={s.name}>
                          {s.name} ({s.status})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {channel !== 'WHATSAPP' && (
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">
                      Akun Kanal Pengirim
                    </label>
                    {channelAccounts.filter((a) => a.channel === channel && a.isActive).length === 0 ? (
                      <div className="h-9 px-3 flex items-center bg-amber-50 border border-amber-200 rounded-md text-[11px] text-amber-800">
                        Belum ada akun {channel} aktif di Integrasi &amp; Kanal → Omnichannel.
                      </div>
                    ) : (
                      <select
                        value={channelAccountId}
                        onChange={(e) => setChannelAccountId(e.target.value)}
                        className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] focus:outline-none focus:border-indigo-500"
                      >
                        {channelAccounts
                          .filter((a) => a.channel === channel && a.isActive)
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} ({a.accountId})
                            </option>
                          ))}
                      </select>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 2. Target Recipients */}
            <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3.5 sm:space-y-4">
              <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-2">
                <span className="w-5 h-5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs flex items-center justify-center font-bold">
                  2
                </span>
                <span>Pilih Kontak Penerima ({targetCount} Terpilih)</span>
              </h3>

              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={recipientMode === 'ALL' ? 'primary' : 'secondary'}
                  onClick={() => setRecipientMode('ALL')}
                >
                  Semua Kontak ({allContacts.length})
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={recipientMode === 'TAGS' ? 'primary' : 'secondary'}
                  onClick={() => setRecipientMode('TAGS')}
                >
                  Filter Tag Segmen
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={recipientMode === 'MANUAL' ? 'primary' : 'secondary'}
                  onClick={() => setRecipientMode('MANUAL')}
                >
                  Pilih Manual ({selectedContactIds.length})
                </Button>
              </div>

              {recipientMode === 'TAGS' && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">
                    Pilih Tag
                  </label>
                  <select
                    value={selectedTag}
                    onChange={(e) => setSelectedTag(e.target.value)}
                    className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-[13px] focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">-- Pilih Tag --</option>
                    {availableTags.map((tag) => (
                      <option key={tag} value={tag}>
                        {tag} ({allContacts.filter((c) => c.tags?.includes(tag)).length} kontak)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {recipientMode === 'MANUAL' && (() => {
                const q = manualContactSearch.trim().toLowerCase();
                const filteredManual = q
                  ? allContacts.filter(
                      (c) =>
                        (c.nama_lengkap || '').toLowerCase().includes(q) ||
                        (c.nama_panggilan || '').toLowerCase().includes(q) ||
                        (c.nomor_whatsapp || '').toLowerCase().includes(q) ||
                        (c.tags || '').toLowerCase().includes(q)
                    )
                  : allContacts;
                const filteredIds = filteredManual.map((c) => c.id);
                const allFilteredSelected =
                  filteredIds.length > 0 && filteredIds.every((id) => selectedContactIds.includes(id));
                const visibleManual = filteredManual.slice(0, 300);

                return (
                  <div className="border border-gray-200 rounded-md p-3 space-y-2">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-gray-200 text-xs">
                      <span className="font-semibold text-gray-700">
                        Daftar Kontak ({filteredManual.length.toLocaleString('id-ID')}):
                      </span>
                      <div className="flex items-center gap-2 flex-1 sm:max-w-xs">
                        <div className="relative flex-1">
                          <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="text"
                            value={manualContactSearch}
                            onChange={(e) => setManualContactSearch(e.target.value)}
                            placeholder="Cari nama / nomor WA / tag..."
                            className="w-full h-7 pl-7 pr-6 border border-gray-200 rounded text-xs focus:outline-none focus:border-indigo-500"
                          />
                          {manualContactSearch && (
                            <button
                              type="button"
                              onClick={() => setManualContactSearch('')}
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (allFilteredSelected) {
                              const rmSet = new Set(filteredIds);
                              setSelectedContactIds((prev) => prev.filter((id) => !rmSet.has(id)));
                            } else {
                              setSelectedContactIds((prev) =>
                                Array.from(new Set([...prev, ...filteredIds]))
                              );
                            }
                          }}
                          className="text-indigo-600 hover:underline font-medium shrink-0"
                        >
                          {allFilteredSelected ? 'Hapus Pilihan' : 'Pilih Semua'}
                        </button>
                      </div>
                    </div>
                    <div className="max-h-56 overflow-y-auto space-y-1">
                      {visibleManual.length === 0 ? (
                        <p className="text-xs text-gray-400 text-center py-4">
                          Tidak ada kontak yang cocok dengan pencarian.
                        </p>
                      ) : (
                        visibleManual.map((contact) => (
                          <label
                            key={contact.id}
                            className="flex items-center gap-2 p-1.5 hover:bg-gray-50 rounded text-xs cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={selectedContactIds.includes(contact.id)}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedContactIds((prev) =>
                                    prev.includes(contact.id) ? prev : [...prev, contact.id]
                                  );
                                } else {
                                  setSelectedContactIds((prev) => prev.filter((id) => id !== contact.id));
                                }
                              }}
                              className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="font-medium text-gray-900">{contact.nama_lengkap}</span>
                            <span className="text-gray-400 font-mono">({contact.nomor_whatsapp})</span>
                          </label>
                        ))
                      )}
                    </div>
                    {filteredManual.length > visibleManual.length && (
                      <p className="text-[11px] text-gray-500 pt-1 border-t border-gray-100">
                        Menampilkan 300 dari {filteredManual.length.toLocaleString('id-ID')} kontak. Gunakan
                        kolom cari di atas untuk mempersempit daftar, atau klik &quot;Pilih Semua&quot; untuk
                        memilih seluruh hasil.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* 3. Message Composer */}
            <div className="bg-white rounded-lg border border-gray-200 p-5 space-y-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-2">
                  <span className="w-5 h-5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs flex items-center justify-center font-bold">
                    3
                  </span>
                  <span>Isi Pesan Siaran</span>
                </h3>

                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] text-gray-500">Variabel:</span>
                  {['{nama_panggilan}', '{nama_lengkap}', '{alamat}'].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => insertVariable(` ${v}`)}
                      className="px-2 py-0.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded text-[11px] font-mono border border-gray-200"
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>

              {messageTemplates.length > 0 && (
                <div className="flex flex-col sm:flex-row sm:items-center gap-2 p-2.5 rounded-md bg-gray-50 border border-gray-200">
                  <label className="text-[11px] font-medium text-gray-600 shrink-0">
                    Pakai Master Template:
                  </label>
                  <select
                    defaultValue=""
                    onChange={(e) => {
                      const tpl = messageTemplates.find((t) => t.id === e.target.value);
                      if (tpl) {
                        setMessageTemplate(tpl.content);
                        if (!title.trim()) setTitle(tpl.name);
                        e.target.value = '';
                      }
                    }}
                    className="w-full flex-none sm:flex-1 min-w-0 h-8 px-2.5 bg-white border border-gray-200 rounded text-xs text-gray-700 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">-- Pilih template siaran tersimpan --</option>
                    {messageTemplates
                      .filter((t) => t.channel === 'ALL' || t.channel === channel)
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          [{t.category}] {t.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <textarea
                rows={5}
                required
                value={messageTemplate}
                onChange={(e) => setMessageTemplate(e.target.value)}
                className="w-full p-3 bg-white border border-gray-200 rounded-md text-[13px] leading-relaxed focus:outline-none focus:border-indigo-500"
                placeholder="Tulis pesan siaran Anda..."
              />

              {/* Lampiran Media Kampanye */}
              <div className="pt-2 border-t border-gray-100">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="*/*"
                  onChange={handleLocalFileUpload}
                  className="hidden"
                />

                <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                  <div className="flex items-center gap-1.5 text-xs text-gray-700 font-medium">
                    <Paperclip className="w-3.5 h-3.5 text-gray-500" />
                    <span>Lampiran Media Kampanye (Opsional)</span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={uploadingMedia}
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-gray-700 bg-white hover:bg-gray-50 border border-gray-200 rounded-md transition-colors disabled:opacity-50"
                    >
                      <Paperclip className="w-3.5 h-3.5 text-gray-500" />
                      <span>{uploadingMedia ? 'Mengunggah...' : 'Unggah File'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowMediaPickerModal(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-md transition-colors"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Dari Galeri</span>
                    </button>
                  </div>
                </div>

                {attachedMedia ? (
                  <div className="flex items-center justify-between gap-3 p-2.5 rounded-md bg-gray-50 border border-gray-200 text-xs">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {attachedMedia.type === 'image' ? (
                        <img
                          src={attachedMedia.url}
                          alt="Pratinjau"
                          className="w-10 h-10 object-cover rounded border border-gray-200 shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
                          <Paperclip className="w-5 h-5" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="font-medium text-gray-900 truncate max-w-[280px]">
                          {attachedMedia.name}
                        </div>
                        <div className="text-[11px] text-gray-500 flex items-center gap-2">
                          <span className="uppercase text-[10px] font-semibold text-indigo-600">
                            {attachedMedia.type}
                          </span>
                          <span>•</span>
                          <a
                            href={sanitizeSafeUrl(attachedMedia.url) || undefined}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-indigo-600 hover:text-indigo-800 font-medium inline-flex items-center gap-0.5"
                          >
                            <span>Pratinjau</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setAttachedMedia(null)}
                      title="Hapus Lampiran"
                      className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-gray-400 italic">
                    Belum ada media dilampirkan. Pesan akan dikirimkan berupa teks murni.
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Right Column */}
          <div className="space-y-4 sm:space-y-5">
            <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3.5 sm:space-y-4">
              <button
                type="button"
                onClick={() => setShowMobileSafety((v) => !v)}
                className="lg:pointer-events-none w-full flex items-center justify-between gap-2 text-left"
              >
                <h3 className="font-semibold text-gray-900 text-sm">
                  Jeda &amp; Keamanan Pengiriman
                </h3>
                <span className="lg:hidden text-[11px] font-medium text-indigo-600 inline-flex items-center gap-0.5 shrink-0">
                  <span>{showMobileSafety ? 'Tutup' : `~${estimatedMinutes} mnt`}</span>
                  {showMobileSafety ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>

              <div className={`${showMobileSafety ? 'block' : 'hidden lg:block'} space-y-3 text-xs`}>
                <div>
                  <div className="flex justify-between font-medium text-gray-700 mb-1">
                    <span>Jeda Antar Pesan</span>
                    <span className="text-indigo-600 font-mono font-semibold">{delaySeconds} Detik</span>
                  </div>
                  <input
                    type="range"
                    min="3"
                    max="20"
                    step="1"
                    value={delaySeconds}
                    onChange={(e) => setDelaySeconds(parseInt(e.target.value, 10))}
                    className="w-full accent-indigo-600 cursor-pointer"
                  />
                  <span className="text-[11px] text-gray-400">
                    Disarankan minimal 5 detik per pesan.
                  </span>
                </div>

                <div className="pt-2 border-t border-gray-200">
                  <div className="flex justify-between font-medium text-gray-700 mb-1">
                    <span>Jeda Interval Batch</span>
                    <span className="text-indigo-600 font-mono font-semibold">{intervalSeconds} Detik</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="120"
                    step="5"
                    value={intervalSeconds}
                    onChange={(e) => setIntervalSeconds(parseInt(e.target.value, 10))}
                    className="w-full accent-indigo-600 cursor-pointer"
                  />
                  <div className="text-[11px] text-gray-400 mt-1">
                    Istirahat {intervalSeconds} detik setiap {batchSize} pesan.
                  </div>
                </div>

                <div className="pt-2 border-t border-gray-200">
                  <label className="block font-medium text-gray-700 mb-1">
                    Ukuran Batch (Pesan per jeda)
                  </label>
                  <input
                    type="number"
                    min="5"
                    max="50"
                    value={batchSize}
                    onChange={(e) => setBatchSize(parseInt(e.target.value, 10) || 10)}
                    className="w-full h-9 px-3 bg-white border border-gray-200 rounded-md text-xs font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div className="bg-indigo-50/60 border border-indigo-200 p-3 rounded-md text-indigo-900 space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold text-xs">
                    <Info className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Estimasi Pengiriman</span>
                  </div>
                  <div className="text-xs tabular-nums">
                    Target: <strong>{targetCount}</strong> pesan
                  </div>
                  <div className="text-xs tabular-nums">
                    Perkiraan waktu: <strong>~{estimatedMinutes} menit</strong>
                  </div>
                </div>
              </div>
            </div>

            <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5">
              <button
                type="button"
                onClick={() => setShowMobilePreview((v) => !v)}
                className="lg:pointer-events-none w-full flex items-center justify-between gap-2 text-left"
              >
                <h4 className="font-semibold text-gray-700 text-xs uppercase tracking-wider flex items-center gap-1.5">
                  <Eye className="w-3.5 h-3.5 text-gray-400" />
                  <span>Pratinjau Pesan</span>
                </h4>
                <span className="lg:hidden text-[11px] font-medium text-indigo-600 inline-flex items-center gap-0.5 shrink-0">
                  <span>{showMobilePreview ? 'Sembunyikan' : 'Lihat'}</span>
                  {showMobilePreview ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>

              <div className={`${showMobilePreview ? 'mt-3 block' : 'hidden lg:mt-3 lg:block'}`}>
                <div className="bg-[#e5ddd5] p-3.5 sm:p-4 rounded-lg border border-gray-200">
                  <div className="bg-white rounded-md p-3 text-xs shadow-sm max-w-[90%] ml-auto text-gray-800 whitespace-pre-wrap leading-relaxed">
                    {previewMessage || '(Ketik pesan untuk melihat pratinjau)'}
                    <div className="text-[10px] text-gray-400 text-right mt-1 font-mono">10:30</div>
                  </div>
                </div>
                <p className="text-[11px] text-gray-400 mt-2 text-center truncate">
                  Simulasi: {sampleContact.nama_lengkap} ({sampleContact.nomor_whatsapp})
                </p>
              </div>
            </div>

            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="w-full"
              isLoading={isSubmitting}
              disabled={targetCount === 0}
            >
              {broadcastType === 'SCHEDULED'
                ? `Jadwalkan Siaran (${targetCount} Kontak)`
                : `Kirim Sekarang (${targetCount} Kontak)`}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="bg-white rounded-lg border border-gray-200 p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-1 flex-col sm:flex-row sm:items-center gap-2 min-w-0">
              <div className="relative flex-1 max-w-sm">
                <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  placeholder="Cari judul kampanye atau isi pesan..."
                  value={historySearch}
                  onChange={(e) => {
                    setHistorySearch(e.target.value);
                    setHistoryPage(1);
                  }}
                  className="w-full h-9 pl-9 pr-8 bg-white border border-gray-200 rounded-md text-xs text-gray-800 placeholder-gray-400 focus:outline-none focus:border-indigo-500"
                />
                {historySearch && (
                  <button
                    type="button"
                    onClick={() => {
                      setHistorySearch('');
                      setHistoryPage(1);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <select
                value={historyStatusFilter}
                onChange={(e) => {
                  setHistoryStatusFilter(e.target.value);
                  setHistoryPage(1);
                }}
                className="h-9 px-2.5 bg-white border border-gray-200 rounded-md text-xs text-gray-700 focus:outline-none focus:border-indigo-500"
              >
                <option value="ALL">Semua Status</option>
                <option value="COMPLETED">Selesai</option>
                <option value="RUNNING">Berjalan</option>
                <option value="SCHEDULED">Terjadwal</option>
                <option value="CANCELLED">Dibatalkan</option>
                <option value="FAILED">Gagal</option>
              </select>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={loadCampaigns}
              isLoading={loading}
            >
              Segarkan
            </Button>
          </div>

          <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
            {loading && campaigns.length === 0 ? (
              <LoadingState message="Memuat riwayat kampanye siaran..." />
            ) : historyError && campaigns.length === 0 ? (
              <ErrorState message={historyError} onRetry={loadCampaigns} />
            ) : campaigns.length === 0 ? (
              <EmptyState
                title="Belum ada riwayat siaran"
                description="Belum ada kampanye siaran yang tercatat."
                action={
                  canSendBroadcast ? (
                    <Button variant="primary" size="sm" onClick={() => setActiveTab('create')}>
                      Buat Siaran Baru
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="divide-y divide-gray-200">
                {campaigns.map((camp) => {
                  const total = camp.totalCount || 1;
                  const percentSent = Math.round((camp.sentCount / total) * 100);
                  const percentDelivered = Math.round((camp.deliveredCount / total) * 100);
                  const percentRead = Math.round((camp.readCount / total) * 100);

                  return (
                    <div key={camp.id} className="p-5 hover:bg-gray-50 transition-colors">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-3">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <h4 className="font-semibold text-gray-900 text-sm">{camp.title}</h4>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                              {camp.channel || 'WHATSAPP'}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-gray-100 text-gray-700 border border-gray-200">
                              {camp.type}
                            </span>
                          </div>

                          <div className="text-xs text-gray-500 mt-1 flex flex-wrap items-center gap-3 tabular-nums">
                            <span>Dibuat: {new Date(camp.createdAt).toLocaleString('id-ID')}</span>
                            {camp.scheduledAt && (
                              <span className="text-blue-700 font-medium">
                                Jadwal: {new Date(camp.scheduledAt).toLocaleString('id-ID')}
                              </span>
                            )}
                            <span>
                              Jeda: {camp.delaySeconds}s (interval {camp.intervalSeconds}s)
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                              camp.status === 'COMPLETED'
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : camp.status === 'PROCESSING'
                                ? 'bg-blue-50 text-blue-700 border-blue-200'
                                : camp.status === 'CANCELLED'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-gray-100 text-gray-700 border-gray-200'
                            }`}
                          >
                            {camp.status}
                          </span>

                          {canSendBroadcast && (camp.status === 'PROCESSING' || camp.status === 'SCHEDULED') && (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => setCancelTargetId(camp.id)}
                            >
                              Batalkan
                            </Button>
                          )}

                          {canSendBroadcast && camp.failedCount > 0 && camp.status !== 'PROCESSING' && (
                            <Button
                              variant="secondary"
                              size="sm"
                              isLoading={retryingId === camp.id}
                              onClick={async () => {
                                setRetryingId(camp.id);
                                try {
                                  const res = await api.retryFailedCampaign(camp.id);
                                  toast.success(
                                    `${res.retriedCount} penerima gagal dimasukkan kembali ke antrean.`
                                  );
                                  loadCampaigns();
                                } catch (err: any) {
                                  toast.error(
                                    err.response?.data?.error || 'Gagal mengulang pengiriman'
                                  );
                                } finally {
                                  setRetryingId(null);
                                }
                              }}
                            >
                              Ulangi Gagal ({camp.failedCount})
                            </Button>
                          )}

                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleOpenDetail(camp.id)}
                          >
                            Detail Lead
                          </Button>
                        </div>
                      </div>

                      {/* Pratinjau Pesan & Media Kampanye */}
                      <div className="mb-3 p-2.5 rounded-md bg-gray-50 border border-gray-200 text-xs text-gray-800 space-y-1.5">
                        <div className="flex items-start gap-2">
                          <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider shrink-0 mt-0.5">
                            Pesan:
                          </span>
                          <p className="whitespace-pre-line text-gray-700 leading-relaxed font-sans line-clamp-2">
                            {camp.messageTemplate}
                          </p>
                        </div>

                        {camp.mediaUrl && (
                          <div className="flex items-center gap-2 pt-1 border-t border-gray-200/70">
                            <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider shrink-0">
                              Media:
                            </span>
                            <div className="inline-flex items-center gap-2 px-2 py-0.5 rounded bg-white border border-gray-200 text-[11px]">
                              {camp.mediaType === 'image' ? (
                                <img
                                  src={camp.mediaUrl}
                                  alt="Lampiran Kampanye"
                                  className="w-5 h-5 object-cover rounded shrink-0 border border-gray-100"
                                />
                              ) : (
                                <Paperclip className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                              )}
                              <span className="font-mono text-gray-800 truncate max-w-[200px]">
                                {camp.mediaName || 'Berkas Lampiran'}
                              </span>
                              <a
                                href={sanitizeSafeUrl(camp.mediaUrl) || undefined}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-indigo-600 hover:text-indigo-800 font-medium inline-flex items-center gap-0.5 ml-1"
                              >
                                <span>Buka</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="w-full bg-gray-100 h-2 rounded overflow-hidden flex mb-2.5">
                        <div
                          className="bg-indigo-600 h-2 transition-all"
                          style={{ width: `${percentRead}%` }}
                          title={`Dibaca: ${camp.readCount} (${percentRead}%)`}
                        />
                        <div
                          className="bg-emerald-600 h-2 transition-all"
                          style={{ width: `${Math.max(0, percentDelivered - percentRead)}%` }}
                          title={`Sampai: ${camp.deliveredCount} (${percentDelivered}%)`}
                        />
                        <div
                          className="bg-blue-500 h-2 transition-all"
                          style={{ width: `${Math.max(0, percentSent - percentDelivered)}%` }}
                          title={`Terkirim: ${camp.sentCount} (${percentSent}%)`}
                        />
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs text-gray-600 tabular-nums">
                        <div>
                          Total Target: <strong className="text-gray-900">{camp.totalCount}</strong>
                        </div>
                        <div className="text-blue-700">
                          Terkirim: <strong>{camp.sentCount}</strong>
                        </div>
                        <div className="text-emerald-700">
                          Sampai: <strong>{camp.deliveredCount}</strong>
                        </div>
                        <div className="text-indigo-700">
                          Dibaca: <strong>{camp.readCount}</strong>
                        </div>
                        <div className="text-red-600">
                          Gagal: <strong>{camp.failedCount}</strong>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <TablePagination
              page={historyPage}
              limit={historyLimit}
              total={historyTotal}
              totalPages={historyTotalPages}
              onPageChange={setHistoryPage}
              onLimitChange={(nextLimit) => {
                setHistoryLimit(nextLimit);
                setHistoryPage(1);
              }}
              limitOptions={[10, 25, 50, 100]}
              itemLabel="kampanye siaran"
              loading={loading}
            />
          </div>
        </div>
      )}

      {/* Campaign Detail Modal */}
      <Modal
        isOpen={isDetailOpen}
        onClose={() => setIsDetailOpen(false)}
        title={selectedCampaign ? `Detail Pengiriman: ${selectedCampaign.title}` : 'Detail Pengiriman'}
        subtitle="Daftar penerima dan status tanda terima WhatsApp"
        maxWidthClass="max-w-3xl"
        footer={
          <Button variant="secondary" onClick={() => setIsDetailOpen(false)}>
            Tutup
          </Button>
        }
      >
        {loadingDetail || !selectedCampaign ? (
          <LoadingState message="Memuat daftar penerima..." />
        ) : selectedCampaign.recipients.length === 0 ? (
          <EmptyState title="Tidak ada penerima" description="Kampanye ini belum memiliki daftar penerima." />
        ) : (
          <>
            {/* Ringkasan Konten Pesan & Lampiran Kampanye */}
            <div className="mb-4 p-3 rounded-lg bg-gray-50 border border-gray-200 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2 border-b border-gray-200/80 pb-1.5">
                <span className="font-semibold text-gray-800">Isi Pesan Siaran</span>
                <span className="text-[11px] text-gray-500">Saluran: {selectedCampaign.channel || 'WHATSAPP'}</span>
              </div>
              <div className="whitespace-pre-line text-gray-800 leading-relaxed font-sans bg-white p-2.5 rounded border border-gray-200 max-h-48 overflow-y-auto">
                {selectedCampaign.messageTemplate}
              </div>
              {selectedCampaign.mediaUrl && (
                <div className="flex items-center gap-2 pt-1">
                  <span className="text-[11px] font-medium text-gray-500">Media Terlampir:</span>
                  <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded bg-white border border-gray-200 text-xs">
                    {selectedCampaign.mediaType === 'image' ? (
                      <img
                        src={selectedCampaign.mediaUrl}
                        alt="Lampiran"
                        className="w-6 h-6 object-cover rounded border border-gray-100 shrink-0"
                      />
                    ) : (
                      <Paperclip className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    )}
                    <span className="font-mono text-gray-700 truncate max-w-[240px]">
                      {selectedCampaign.mediaName || 'Berkas Lampiran'}
                    </span>
                    <a
                      href={sanitizeSafeUrl(selectedCampaign.mediaUrl) || undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-indigo-600 hover:text-indigo-800 font-semibold inline-flex items-center gap-1 text-[11px]"
                    >
                      <span>Lihat Berkas</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              )}
            </div>

            <div className="sm:hidden border border-gray-200 rounded-md divide-y divide-gray-200">
              {selectedCampaign.recipients.map((rec) => {
                const updatedText = rec.readAt
                  ? new Date(rec.readAt).toLocaleString('id-ID')
                  : rec.deliveredAt
                  ? new Date(rec.deliveredAt).toLocaleString('id-ID')
                  : rec.sentAt
                  ? new Date(rec.sentAt).toLocaleString('id-ID')
                  : '-';
                return (
                  <div key={rec.id} className="p-3 bg-white space-y-1 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-gray-900 truncate">
                          {rec.contact?.nama_lengkap || '-'}
                        </div>
                        <div className="font-mono text-[11px] text-gray-500">+{rec.phone}</div>
                      </div>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border shrink-0 ${
                          rec.status === 'READ'
                            ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            : rec.status === 'DELIVERED'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : rec.status === 'SENT'
                            ? 'bg-blue-50 text-blue-700 border-blue-200'
                            : rec.status === 'FAILED'
                            ? 'bg-red-50 text-red-700 border-red-200'
                            : 'bg-gray-100 text-gray-700 border-gray-200'
                        }`}
                      >
                        {rec.status === 'READ'
                          ? 'Dibaca'
                          : rec.status === 'DELIVERED'
                          ? 'Sampai'
                          : rec.status === 'SENT'
                          ? 'Terkirim'
                          : rec.status === 'FAILED'
                          ? 'Gagal'
                          : 'Pending'}
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-gray-400 tabular-nums">
                      Pembaruan: {updatedText}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="hidden sm:block border border-gray-200 rounded-md overflow-x-auto">
              <table className="w-full min-w-[480px] text-left text-xs">
                <thead className="bg-gray-50 text-gray-500 font-semibold border-b border-gray-200">
                  <tr>
                    <th className="py-2.5 px-3">Pelanggan</th>
                    <th className="py-2.5 px-3">Nomor WA</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Waktu Pembaruan</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {selectedCampaign.recipients.map((rec) => (
                    <tr key={rec.id} className="hover:bg-gray-50">
                      <td className="py-2.5 px-3 font-medium text-gray-900">
                        {rec.contact?.nama_lengkap || '-'}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-gray-600">+{rec.phone}</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold border ${
                            rec.status === 'READ'
                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                              : rec.status === 'DELIVERED'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : rec.status === 'SENT'
                              ? 'bg-blue-50 text-blue-700 border-blue-200'
                              : rec.status === 'FAILED'
                              ? 'bg-red-50 text-red-700 border-red-200'
                              : 'bg-gray-100 text-gray-700 border-gray-200'
                          }`}
                        >
                          {rec.status === 'READ'
                            ? 'Dibaca'
                            : rec.status === 'DELIVERED'
                            ? 'Sampai'
                            : rec.status === 'SENT'
                            ? 'Terkirim'
                            : rec.status === 'FAILED'
                            ? 'Gagal'
                            : 'Pending'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-gray-500 font-mono text-[11px] tabular-nums">
                        {rec.readAt
                          ? new Date(rec.readAt).toLocaleString('id-ID')
                          : rec.deliveredAt
                          ? new Date(rec.deliveredAt).toLocaleString('id-ID')
                          : rec.sentAt
                          ? new Date(rec.sentAt).toLocaleString('id-ID')
                          : '-'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Modal>

      <ConfirmModal
        isOpen={cancelTargetId !== null}
        onClose={() => setCancelTargetId(null)}
        onConfirm={handleConfirmCancel}
        isLoading={cancelling}
        title="Batalkan Kampanye Siaran?"
        description="Sisa pesan dalam antrean tidak akan dikirimkan. Pesan yang sudah terkirim tetap tercatat."
        confirmLabel="Ya, Batalkan"
        variant="danger"
      />

      <MediaLibraryPickerModal
        isOpen={showMediaPickerModal}
        onClose={() => setShowMediaPickerModal(false)}
        title="Pilih Media Lampiran Siaran"
        allowedKinds={['image', 'video', 'document', 'audio']}
        defaultKind="all"
        onConfirm={(picked) => {
          if (picked[0]) {
            const item = picked[0];
            const resolvedType = item.mimeType?.startsWith('image/')
              ? 'image'
              : item.mimeType?.startsWith('video/')
              ? 'video'
              : item.mimeType?.startsWith('audio/')
              ? 'audio'
              : 'document';
            setAttachedMedia({
              url: item.url || item.relativeUrl,
              type: resolvedType,
              name: item.filename || 'media-lampiran',
            });
            toast.success(`Media "${item.filename}" dipilih untuk kampanye siaran.`);
          }
          setShowMediaPickerModal(false);
        }}
      />
    </div>
  );
};

export default Broadcasts;
