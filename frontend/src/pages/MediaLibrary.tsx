import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Trash2,
  Copy,
  Send,
  Film,
  Search,
  Eye,
  X,
  ExternalLink,
  UploadCloud,
  AlertTriangle,
  FileText,
  Music,
  Download,
  Check,
  SlidersHorizontal,
} from 'lucide-react';
import api from '../services/api';
import { AuthStatus, MediaLibraryCriteria, MediaLibraryItem } from '../types';
import { Button } from '../components/ui/Button';
import { useToast } from '../components/ui/ToastProvider';
import { EmptyState } from '../components/ui/StateBlocks';
import { TablePagination } from '../components/ui/Pagination';
import { resolveCrmMediaUrl } from '../components/ui/MediaLibraryPickerModal';
import { hasPerm } from '../lib/permissions';

interface MediaLibraryProps {
  currentUser?: AuthStatus['user'] | null;
  onUseInPost?: (mediaUrl: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const CHANNEL_BADGES: Record<string, { label: string; cls: string; dot: string }> = {
  WHATSAPP: {
    label: 'WhatsApp',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-emerald-500',
  },
  INSTAGRAM: {
    label: 'Instagram',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-rose-400',
  },
  FACEBOOK: {
    label: 'Facebook',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-blue-500',
  },
  THREADS: {
    label: 'Threads',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-slate-600',
  },
  TELEGRAM: {
    label: 'Telegram',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-sky-500',
  },
  DIRECT: {
    label: 'Galeri',
    cls: 'bg-slate-50 text-slate-700 border-slate-200',
    dot: 'bg-indigo-500',
  },
};

const SOURCE_LABELS: Record<string, string> = {
  INBOUND: 'Pesan Masuk',
  OUTBOUND: 'Pesan Keluar',
  UPLOAD: 'Unggahan Langsung',
  BROADCAST: 'Siaran',
};

const DEFAULT_BULK_CRITERIA: MediaLibraryCriteria = {
  kind: 'all',
  channel: 'all',
  sessionName: 'all',
  source: 'all',
  q: '',
  olderThanDays: undefined,
  minSizeMb: undefined,
};

function hasAnyActiveCriteria(c: MediaLibraryCriteria): boolean {
  return Boolean(
    (c.kind && c.kind !== 'all') ||
      (c.channel && c.channel !== 'all') ||
      (c.sessionName && c.sessionName !== 'all') ||
      (c.source && c.source !== 'all') ||
      (c.q && c.q.trim()) ||
      (c.olderThanDays && c.olderThanDays > 0) ||
      (c.minSizeMb && c.minSizeMb > 0)
  );
}

const MediaGridSkeleton: React.FC<{ count?: number }> = ({ count = 15 }) => (
  <div
    aria-label="Memuat galeri media"
    className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 sm:gap-4"
  >
    {Array.from({ length: count }).map((_, idx) => (
      <div
        key={idx}
        className="rounded-lg border border-gray-200 overflow-hidden bg-white flex flex-col animate-pulse"
      >
        <div className="aspect-video bg-slate-200 relative">
          <div className="absolute top-2 left-2 h-4 w-20 rounded bg-slate-300" />
          <div className="absolute bottom-2 right-2 h-3.5 w-11 rounded bg-slate-300" />
        </div>
        <div className="p-2.5 space-y-2 flex-1 flex flex-col justify-between">
          <div className="space-y-1.5">
            <div className="h-3 w-4/5 rounded bg-slate-200" />
            <div className="h-2.5 w-1/2 rounded bg-slate-100" />
            <div className="flex items-center justify-between pt-0.5">
              <div className="h-2.5 w-12 rounded bg-slate-100" />
              <div className="h-2.5 w-14 rounded bg-slate-100" />
            </div>
          </div>
          <div className="flex items-center justify-between pt-1.5 border-t border-gray-100">
            <div className="flex items-center gap-1">
              <div className="h-6 w-6 rounded bg-slate-100" />
              <div className="h-6 w-6 rounded bg-slate-100" />
            </div>
            <div className="h-6 w-6 rounded bg-slate-100" />
          </div>
        </div>
      </div>
    ))}
  </div>
);

export const MediaLibrary: React.FC<MediaLibraryProps> = ({ currentUser, onUseInPost }) => {
  const canEdit = hasPerm(currentUser, 'broadcasts.send');
  const toast = useToast();

  // Paginated gallery state
  const [items, setItems] = useState<MediaLibraryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(24);
  const [totalFiltered, setTotalFiltered] = useState(0);
  const [totalAll, setTotalAll] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [totalBytes, setTotalBytes] = useState(0);
  const [filteredBytes, setFilteredBytes] = useState(0);
  const [availableChannels, setAvailableChannels] = useState<string[]>([]);
  const [availableSessions, setAvailableSessions] = useState<string[]>([]);

  // Filter controls
  const [filterKind, setFilterKind] = useState<'all' | 'image' | 'video' | 'document' | 'audio'>('all');
  const [filterChannel, setFilterChannel] = useState<'all' | string>('all');
  const [filterSession, setFilterSession] = useState<'all' | string>('all');
  const [filterSource, setFilterSource] = useState<'all' | string>('all');
  const [filterOlderDays, setFilterOlderDays] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Preview & single delete modals
  const [selectedPreview, setSelectedPreview] = useState<MediaLibraryItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MediaLibraryItem | null>(null);

  // Manual multi-select & bulk-delete by criteria
  const [selectedFilenames, setSelectedFilenames] = useState<string[]>([]);
  const [confirmSelectedDeleteOpen, setConfirmSelectedDeleteOpen] = useState(false);
  const [bulkDeletingSelected, setBulkDeletingSelected] = useState(false);

  const [criteriaModalOpen, setCriteriaModalOpen] = useState(false);
  const [bulkCriteria, setBulkCriteria] = useState<MediaLibraryCriteria>(DEFAULT_BULK_CRITERIA);
  const [confirmAllEmptyCriteria, setConfirmAllEmptyCriteria] = useState(false);
  const [criteriaPreviewLoading, setCriteriaPreviewLoading] = useState(false);
  const [criteriaPreview, setCriteriaPreview] = useState<{
    count: number;
    totalBytes: number;
    sampleFilenames: string[];
  } | null>(null);
  const [bulkDeletingCriteria, setBulkDeletingCriteria] = useState(false);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
    }, 220);
    return () => clearTimeout(t);
  }, [searchTerm]);

  const loadMedia = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getMediaLibraryPage({
        page,
        limit,
        kind: filterKind,
        channel: filterChannel,
        sessionName: filterSession,
        source: filterSource,
        q: debouncedSearch || undefined,
        olderThanDays: filterOlderDays ? Number(filterOlderDays) : undefined,
      });
      setItems(res.data || []);
      setTotalFiltered(res.pagination.total ?? res.data.length);
      setTotalAll(res.pagination.totalAll ?? res.pagination.total ?? res.data.length);
      setTotalPages(Math.max(1, res.pagination.totalPages || 1));
      setTotalBytes(res.pagination.totalBytes ?? 0);
      setFilteredBytes(res.pagination.filteredBytes ?? 0);
      setAvailableChannels(res.facets?.channels || []);
      setAvailableSessions(res.facets?.sessions || []);
      if (res.pagination.page && res.pagination.page !== page) {
        setPage(res.pagination.page);
      }
    } catch {
      toast.error('Gagal memuat berkas galeri');
    } finally {
      setLoading(false);
    }
  }, [
    page,
    limit,
    filterKind,
    filterChannel,
    filterSession,
    filterSource,
    debouncedSearch,
    filterOlderDays,
    toast,
  ]);

  useEffect(() => {
    void loadMedia();
  }, [loadMedia]);

  // Keep selections scoped to current visible items after reload/page switch
  useEffect(() => {
    const visible = new Set(items.map((i) => i.filename));
    setSelectedFilenames((prev) => {
      const next = prev.filter((name) => visible.has(name));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  // Dry-run preview inside "Hapus Berdasarkan Kriteria" modal
  useEffect(() => {
    if (!criteriaModalOpen) return;
    let cancelled = false;
    setCriteriaPreviewLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.bulkDeleteMedia({
          criteria: bulkCriteria,
          dryRun: true,
        });
        if (!cancelled) {
          setCriteriaPreview({
            count: res.count || 0,
            totalBytes: res.totalBytes || 0,
            sampleFilenames: res.sampleFilenames || [],
          });
        }
      } catch {
        if (!cancelled) {
          setCriteriaPreview(null);
        }
      } finally {
        if (!cancelled) setCriteriaPreviewLoading(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [criteriaModalOpen, bulkCriteria]);

  const scrollGridToTop = () => {
    gridScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    setUploading(true);
    try {
      let okCount = 0;
      for (const file of files) {
        const base64 = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => resolve('');
          reader.readAsDataURL(file);
        });
        if (!base64) continue;
        await api.uploadMedia({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64,
          channel: 'DIRECT',
          label: 'Unggahan Galeri',
          source: 'UPLOAD',
        });
        okCount += 1;
      }
      if (okCount > 0) {
        toast.success(`${okCount} berkas berhasil diunggah ke galeri`);
        setPage(1);
        void loadMedia();
      }
    } catch (err: any) {
      toast.error(err.response?.data?.error || 'Gagal mengunggah media');
    } finally {
      setUploading(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteMediaFile(deleteTarget.filename);
      toast.info('Berkas dihapus dari galeri');
      setDeleteTarget(null);
      void loadMedia();
    } catch {
      toast.error('Gagal menghapus media');
    }
  };

  const toggleSelectFile = (filename: string) => {
    setSelectedFilenames((prev) =>
      prev.includes(filename) ? prev.filter((n) => n !== filename) : [...prev, filename]
    );
  };

  const allOnPageSelected =
    items.length > 0 && items.every((item) => selectedFilenames.includes(item.filename));

  const handleToggleSelectAllOnPage = () => {
    if (allOnPageSelected) {
      setSelectedFilenames([]);
    } else {
      setSelectedFilenames(items.map((i) => i.filename));
    }
  };

  const handleConfirmBulkDeleteSelected = async () => {
    if (selectedFilenames.length === 0 || bulkDeletingSelected) return;
    setBulkDeletingSelected(true);
    try {
      const res = await api.bulkDeleteMedia({ filenames: selectedFilenames });
      const deletedCount = res.deleted ?? selectedFilenames.length;
      const freed = res.freedBytes ?? 0;
      toast.success(
        `${deletedCount} berkas dihapus (${formatBytes(freed)} dibebaskan)`
      );
      setSelectedFilenames([]);
      setConfirmSelectedDeleteOpen(false);
      void loadMedia();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Gagal menghapus berkas terpilih');
    } finally {
      setBulkDeletingSelected(false);
    }
  };

  const openCriteriaModalFromCurrentFilters = () => {
    setBulkCriteria({
      kind: filterKind,
      channel: filterChannel,
      sessionName: filterSession,
      source: filterSource,
      q: debouncedSearch || '',
      olderThanDays: filterOlderDays ? Number(filterOlderDays) : undefined,
      minSizeMb: undefined,
    });
    setConfirmAllEmptyCriteria(false);
    setCriteriaPreview(null);
    setCriteriaModalOpen(true);
  };

  const handleConfirmBulkDeleteCriteria = async () => {
    if (bulkDeletingCriteria) return;
    const hasCrit = hasAnyActiveCriteria(bulkCriteria);
    if (!hasCrit && !confirmAllEmptyCriteria) {
      toast.info('Pilih minimal satu kriteria atau centang konfirmasi hapus semua media.');
      return;
    }
    setBulkDeletingCriteria(true);
    try {
      const res = await api.bulkDeleteMedia({ criteria: bulkCriteria });
      const deletedCount = res.deleted ?? 0;
      const freed = res.freedBytes ?? 0;
      toast.success(
        `${deletedCount} berkas dihapus berdasarkan kriteria (${formatBytes(freed)} dibebaskan)`
      );
      setCriteriaModalOpen(false);
      setSelectedFilenames([]);
      setPage(1);
      void loadMedia();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Gagal melakukan hapus massal');
    } finally {
      setBulkDeletingCriteria(false);
    }
  };

  const hasActiveListFilter = Boolean(
    filterChannel !== 'all' ||
      filterSession !== 'all' ||
      filterKind !== 'all' ||
      filterSource !== 'all' ||
      filterOlderDays ||
      searchTerm.trim()
  );

  const selectedBytes = useMemo(() => {
    const selectedSet = new Set(selectedFilenames);
    return items
      .filter((i) => selectedSet.has(i.filename))
      .reduce((acc, i) => acc + i.sizeBytes, 0);
  }, [items, selectedFilenames]);

  return (
    <div className="space-y-4">
      {/* Page Title & Actions Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-base sm:text-lg font-semibold text-gray-900">Galeri</h1>
          <p className="text-xs text-gray-500 mt-0.5">
            Foto, video, audio, dan dokumen dari percakapan pelanggan maupun unggahan langsung.
          </p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={openCriteriaModalFromCurrentFilters}
              className="inline-flex items-center gap-1.5 border-rose-200 text-rose-700 hover:bg-rose-50 hover:border-rose-300"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Hapus Berdasarkan Kriteria</span>
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="*/*"
              multiple
              onChange={(e) => void handleUpload(e)}
              className="hidden"
            />
            <Button
              variant="primary"
              size="sm"
              isLoading={uploading}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 shadow-sm"
            >
              <UploadCloud className="w-4 h-4" />
              <span>Unggah Media Baru</span>
            </Button>
          </div>
        )}
      </div>

      {/* Storage Summary & Filter Bar */}
      <div className="bg-white rounded-lg border border-gray-200 p-3 sm:p-4 space-y-3 shadow-sm">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
            <span>Penyimpanan Terpakai:</span>
            <strong className="font-mono text-gray-900 bg-gray-100 px-2 py-0.5 rounded border border-gray-200">
              {formatBytes(totalBytes)}
            </strong>
            <span className="text-gray-300">•</span>
            <span>
              <strong>{totalFiltered.toLocaleString('id-ID')}</strong> cocok
              {hasActiveListFilter && totalFiltered > 0 ? (
                <span className="text-gray-500"> ({formatBytes(filteredBytes)})</span>
              ) : null}{' '}
              dari <strong>{totalAll.toLocaleString('id-ID')}</strong> total aset
            </span>
          </div>

          {/* Quick Search */}
          <div className="relative w-full lg:w-72">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
              placeholder="Cari file, sesi, atau kontak..."
              className="w-full h-8 pl-8 pr-7 bg-gray-50 border border-gray-200 rounded-md text-xs text-gray-800 placeholder-gray-400 focus:outline-none focus:bg-white focus:border-indigo-500"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setPage(1);
                }}
                aria-label="Hapus pencarian media"
                title="Hapus pencarian"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Filter Controls */}
        <div className="pt-2 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2">
          {/* Format Kind Tabs */}
          <div className="inline-flex flex-wrap rounded-md border border-gray-200 bg-gray-50 p-0.5 text-xs font-medium">
            {(
              [
                { id: 'all', label: 'Semua' },
                { id: 'image', label: 'Foto' },
                { id: 'video', label: 'Video' },
                { id: 'document', label: 'Dokumen' },
                { id: 'audio', label: 'Audio' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setFilterKind(t.id);
                  setPage(1);
                }}
                className={`px-2.5 py-1 rounded transition-colors ${
                  filterKind === t.id
                    ? 'bg-white text-indigo-700 shadow-sm font-semibold'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Channel / Session / Source / Age Filters */}
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={filterChannel}
              onChange={(e) => {
                setFilterChannel(e.target.value);
                setFilterSession('all');
                setPage(1);
              }}
              aria-label="Filter saluran"
              className="h-7 px-2 bg-white border border-gray-200 rounded-md text-xs text-gray-700 focus:outline-none focus:border-indigo-500"
            >
              <option value="all">Semua Saluran</option>
              {availableChannels.map((ch) => (
                <option key={ch} value={ch}>
                  {CHANNEL_BADGES[ch]?.label || ch}
                </option>
              ))}
              {!availableChannels.includes('DIRECT') && (
                <option value="DIRECT">Unggahan Langsung</option>
              )}
            </select>

            {availableSessions.length > 0 && (
              <select
                value={filterSession}
                onChange={(e) => {
                  setFilterSession(e.target.value);
                  setPage(1);
                }}
                aria-label="Filter sesi"
                className="h-7 px-2 bg-white border border-gray-200 rounded-md text-xs font-mono text-gray-700 focus:outline-none focus:border-indigo-500 max-w-[160px]"
              >
                <option value="all">Semua Sesi ({availableSessions.length})</option>
                {availableSessions.map((sess) => (
                  <option key={sess} value={sess}>
                    {sess}
                  </option>
                ))}
              </select>
            )}

            <select
              value={filterSource}
              onChange={(e) => {
                setFilterSource(e.target.value);
                setPage(1);
              }}
              aria-label="Filter sumber"
              className="h-7 px-2 bg-white border border-gray-200 rounded-md text-xs text-gray-700 focus:outline-none focus:border-indigo-500"
            >
              <option value="all">Semua Sumber</option>
              <option value="INBOUND">Masuk</option>
              <option value="OUTBOUND">Keluar</option>
              <option value="UPLOAD">Unggahan</option>
              <option value="BROADCAST">Siaran</option>
            </select>

            <select
              value={filterOlderDays}
              onChange={(e) => {
                setFilterOlderDays(e.target.value);
                setPage(1);
              }}
              aria-label="Filter usia berkas"
              className="h-7 px-2 bg-white border border-gray-200 rounded-md text-xs text-gray-700 focus:outline-none focus:border-indigo-500"
            >
              <option value="">Semua Waktu</option>
              <option value="7">Lebih dari 7 hari</option>
              <option value="30">Lebih dari 30 hari</option>
              <option value="90">Lebih dari 90 hari</option>
              <option value="180">Lebih dari 180 hari</option>
            </select>

            {hasActiveListFilter && (
              <button
                type="button"
                onClick={() => {
                  setFilterChannel('all');
                  setFilterSession('all');
                  setFilterKind('all');
                  setFilterSource('all');
                  setFilterOlderDays('');
                  setSearchTerm('');
                  setPage(1);
                }}
                className="h-7 px-2 text-xs font-medium text-indigo-600 hover:underline"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {/* Bulk Selection Toolbar */}
        {canEdit && (items.length > 0 || selectedFilenames.length > 0) && (
          <div className="pt-2 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleToggleSelectAllOnPage}
                disabled={loading || items.length === 0}
                className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-gray-200 bg-gray-50 hover:bg-gray-100 text-gray-700 font-medium disabled:opacity-50 transition-colors"
              >
                <span
                  className={`w-3.5 h-3.5 rounded border inline-flex items-center justify-center ${
                    allOnPageSelected
                      ? 'bg-indigo-600 border-indigo-600 text-white'
                      : 'bg-white border-gray-300'
                  }`}
                >
                  {allOnPageSelected && <Check className="w-2.5 h-2.5" />}
                </span>
                <span>
                  {allOnPageSelected ? 'Batal Pilih Halaman' : `Pilih Halaman (${items.length})`}
                </span>
              </button>

              {selectedFilenames.length > 0 && (
                <span className="text-gray-600">
                  <strong className="text-gray-900">{selectedFilenames.length}</strong> dipilih (
                  <span className="font-mono">{formatBytes(selectedBytes)}</span>)
                </span>
              )}
            </div>

            {selectedFilenames.length > 0 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedFilenames([])}
                  className="h-7 px-2.5 rounded-md text-gray-600 hover:bg-gray-100 font-medium"
                >
                  Bersihkan
                </button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => setConfirmSelectedDeleteOpen(true)}
                  className="inline-flex items-center gap-1 h-7 px-2.5 text-xs"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Hapus Terpilih ({selectedFilenames.length})</span>
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Media Grid + Pagination Container */}
      <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden flex flex-col">
        <div
          ref={gridScrollRef}
          className="p-3.5 sm:p-5 max-h-[calc(100vh-300px)] min-h-[300px] overflow-y-auto"
        >
          {loading ? (
            <MediaGridSkeleton count={Math.min(limit, 20)} />
          ) : items.length === 0 ? (
            <EmptyState
              title="Belum ada berkas media"
              description={
                hasActiveListFilter
                  ? 'Tidak ada berkas yang sesuai dengan kriteria filter saat ini.'
                  : 'Berkas yang dikirim atau diterima lewat obrolan akan otomatis masuk ke galeri ini.'
              }
            />
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 sm:gap-4">
              {items.map((item) => {
                const chKey = (item.channel || 'DIRECT').toUpperCase();
                const badgeMeta = CHANNEL_BADGES[chKey] || CHANNEL_BADGES.DIRECT;
                const displayLabel =
                  item.label ||
                  (item.sessionName ? `${badgeMeta.label} • ${item.sessionName}` : badgeMeta.label);
                const isSelected = selectedFilenames.includes(item.filename);

                return (
                  <div
                    key={item.filename}
                    className={`group rounded-lg border overflow-hidden bg-white transition-all duration-150 flex flex-col ${
                      isSelected
                        ? 'border-indigo-500 ring-2 ring-indigo-500/20 shadow-sm'
                        : 'border-gray-200 hover:border-indigo-300 hover:shadow-sm'
                    }`}
                  >
                    {/* Thumbnail / Media Frame */}
                    <div
                      onClick={() => setSelectedPreview(item)}
                      className="relative aspect-video bg-gray-100 flex items-center justify-center overflow-hidden cursor-pointer"
                    >
                      {item.mediaKind === 'video' ? (
                        <div className="flex flex-col items-center justify-center text-gray-500">
                          <Film className="w-8 h-8 text-indigo-500 group-hover:scale-110 transition-transform" />
                          <span className="text-[10px] font-mono mt-1">Video</span>
                        </div>
                      ) : item.mediaKind === 'audio' ? (
                        <div className="flex flex-col items-center justify-center text-gray-500">
                          <Music className="w-8 h-8 text-emerald-600 group-hover:scale-110 transition-transform" />
                          <span className="text-[10px] font-mono mt-1">Audio</span>
                        </div>
                      ) : item.mediaKind === 'document' ? (
                        <div className="flex flex-col items-center justify-center px-3 text-center text-gray-600">
                          <FileText className="w-8 h-8 text-amber-600 group-hover:scale-110 transition-transform" />
                          <span className="text-[10px] font-mono font-semibold uppercase mt-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 text-gray-700">
                            {(item.originalFileName || item.filename)
                              .split('.')
                              .pop()
                              ?.slice(0, 6) || 'DOC'}
                          </span>
                        </div>
                      ) : (
                        <img
                          src={resolveCrmMediaUrl(item.relativeUrl)}
                          alt={item.originalFileName || item.filename}
                          loading="lazy"
                          className="w-full h-full object-cover group-hover:scale-103 transition-transform duration-200"
                        />
                      )}

                      {/* Channel & Session Pill */}
                      <div className="absolute top-1.5 left-1.5 max-w-[76%]">
                        <span
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold border shadow-sm backdrop-blur-sm truncate ${badgeMeta.cls}`}
                          title={displayLabel}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${badgeMeta.dot}`} />
                          <span className="truncate">{displayLabel}</span>
                        </span>
                      </div>

                      {/* Selection Checkbox */}
                      {canEdit && (
                        <button
                          type="button"
                          aria-label={`Pilih ${item.originalFileName || item.filename}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelectFile(item.filename);
                          }}
                          className={`absolute top-1.5 right-1.5 w-6 h-6 rounded-md border flex items-center justify-center shadow-sm transition-opacity ${
                            isSelected
                              ? 'bg-indigo-600 border-indigo-600 text-white opacity-100'
                              : 'bg-white/95 border-gray-300 text-transparent opacity-85 sm:opacity-0 sm:group-hover:opacity-100 hover:border-indigo-500'
                          }`}
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      )}

                      {/* Source Indicator */}
                      {item.source && (
                        <div className="absolute bottom-1.5 right-1.5">
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-medium bg-black/60 text-white backdrop-blur-sm">
                            {item.source === 'INBOUND'
                              ? 'Masuk'
                              : item.source === 'OUTBOUND'
                              ? 'Keluar'
                              : item.source === 'BROADCAST'
                              ? 'Siaran'
                              : 'Upload'}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Card Info & Actions */}
                    <div className="p-2.5 space-y-1.5 flex-1 flex flex-col justify-between">
                      <div>
                        <div
                          className="text-[11px] font-mono font-medium text-gray-900 truncate"
                          title={item.originalFileName || item.filename}
                        >
                          {item.originalFileName || item.filename}
                        </div>

                        {item.senderName && (
                          <div
                            className="text-[10px] text-gray-500 truncate"
                            title={`Dari: ${item.senderName}`}
                          >
                            Dari: <span className="font-medium text-gray-700">{item.senderName}</span>
                          </div>
                        )}

                        <div className="text-[10px] text-gray-400 flex items-center justify-between pt-0.5">
                          <span>{formatBytes(item.sizeBytes)}</span>
                          <span>{new Date(item.createdAt).toLocaleDateString('id-ID')}</span>
                        </div>
                      </div>

                      {/* Bottom Action Buttons */}
                      <div className="flex items-center justify-between gap-1 pt-1.5 border-t border-gray-100">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard?.writeText?.(item.url)?.catch(() => {});
                              toast.success('URL media disalin');
                            }}
                            title="Salin tautan media"
                            aria-label={`Salin tautan ${item.originalFileName || item.filename}`}
                            className="p-1 rounded text-gray-600 hover:text-indigo-600 hover:bg-indigo-50 border border-gray-200 transition-colors cursor-pointer"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedPreview(item)}
                            title="Pratinjau media"
                            aria-label={`Pratinjau ${item.originalFileName || item.filename}`}
                            className="p-1 rounded text-gray-600 hover:text-indigo-600 hover:bg-indigo-50 border border-gray-200 transition-colors cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          {canEdit && onUseInPost && (
                            <button
                              type="button"
                              onClick={() => onUseInPost(item.url)}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-medium hover:bg-indigo-700 cursor-pointer"
                            >
                              <Send className="w-2.5 h-2.5" />
                              <span>Pakai</span>
                            </button>
                          )}
                        </div>

                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(item)}
                            className="p-1 rounded text-gray-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                            title="Hapus berkas dari galeri"
                            aria-label={`Hapus ${item.originalFileName || item.filename}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Limit & Pagination Footer */}
        <TablePagination
          page={page}
          limit={limit}
          total={totalFiltered}
          totalPages={totalPages}
          limitOptions={[12, 24, 48, 96]}
          itemLabel="aset"
          loading={loading}
          onPageChange={(nextPage) => {
            setPage(nextPage);
            scrollGridToTop();
          }}
          onLimitChange={(nextLimit) => {
            setLimit(nextLimit);
            setPage(1);
            scrollGridToTop();
          }}
        />
      </div>

      {/* Lightbox / Preview Modal */}
      {selectedPreview &&
        (() => {
          const previewSrc = resolveCrmMediaUrl(selectedPreview.relativeUrl);
          return (
            <div
              className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-6"
              onClick={() => setSelectedPreview(null)}
            >
              <div
                className="relative bg-white rounded-xl border border-gray-200 shadow-2xl max-w-3xl w-full overflow-hidden flex flex-col max-h-[90vh]"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-200 bg-white">
                  <div className="min-w-0 flex-1">
                    <h4 className="text-xs sm:text-sm font-semibold text-gray-900 truncate">
                      {selectedPreview.originalFileName || selectedPreview.filename}
                    </h4>
                    <div className="flex items-center gap-2 text-[10px] text-gray-500 mt-0.5">
                      <span className="font-mono">{formatBytes(selectedPreview.sizeBytes)}</span>
                      <span>•</span>
                      <span>{new Date(selectedPreview.createdAt).toLocaleString('id-ID')}</span>
                      {selectedPreview.label && (
                        <>
                          <span>•</span>
                          <span className="font-semibold text-indigo-700">#{selectedPreview.label}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedPreview(null)}
                    aria-label="Tutup pratinjau media"
                    title="Tutup"
                    className="p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div
                  className={`flex-1 p-4 flex items-center justify-center overflow-auto min-h-[280px] ${
                    selectedPreview.mediaKind === 'video' ? 'bg-slate-950' : 'bg-slate-100'
                  }`}
                >
                  {selectedPreview.mediaKind === 'video' ? (
                    <video
                      src={previewSrc}
                      controls
                      autoPlay
                      className="max-h-[65vh] max-w-full rounded"
                    />
                  ) : selectedPreview.mediaKind === 'audio' ? (
                    <div className="w-full max-w-md bg-white rounded-xl border border-gray-200 shadow-sm p-6 text-center space-y-4">
                      <Music className="w-12 h-12 mx-auto text-emerald-600" />
                      <div className="text-xs font-mono text-gray-800 break-all">
                        {selectedPreview.originalFileName || selectedPreview.filename}
                      </div>
                      <audio src={previewSrc} controls className="w-full" />
                    </div>
                  ) : selectedPreview.mediaKind === 'document' ? (
                    selectedPreview.mimeType === 'application/pdf' ? (
                      <object
                        data={previewSrc}
                        type="application/pdf"
                        className="w-full h-[65vh] rounded border border-gray-200 bg-white"
                      >
                        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center space-y-3 max-w-md mx-auto my-8">
                          <FileText className="w-12 h-12 mx-auto text-amber-600" />
                          <div className="text-sm font-semibold text-gray-900 break-all">
                            {selectedPreview.originalFileName || selectedPreview.filename}
                          </div>
                          <p className="text-xs text-gray-500">
                            Browser tidak dapat merender pratinjau PDF secara langsung.
                          </p>
                          <a
                            href={previewSrc}
                            download={selectedPreview.originalFileName || selectedPreview.filename}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Unduh PDF</span>
                          </a>
                        </div>
                      </object>
                    ) : (
                      <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6 text-center space-y-3 max-w-md w-full">
                        <FileText className="w-12 h-12 mx-auto text-amber-600" />
                        <div className="text-sm font-semibold text-gray-900 break-all">
                          {selectedPreview.originalFileName || selectedPreview.filename}
                        </div>
                        <div className="text-xs text-gray-500 font-mono">
                          {selectedPreview.mimeType} • {formatBytes(selectedPreview.sizeBytes)}
                        </div>
                        <a
                          href={previewSrc}
                          download={selectedPreview.originalFileName || selectedPreview.filename}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Unduh Berkas</span>
                        </a>
                      </div>
                    )
                  ) : (
                    <img
                      src={previewSrc}
                      alt={selectedPreview.filename}
                      className="max-h-[65vh] max-w-full object-contain rounded shadow-sm bg-white"
                    />
                  )}
                </div>

                <div className="flex items-center justify-between p-3 bg-white border-t border-gray-200 text-xs">
                  <a
                    href={previewSrc}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-indigo-600 hover:underline font-medium"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Buka di tab baru</span>
                  </a>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        navigator.clipboard.writeText(selectedPreview.url);
                        toast.success('URL media disalin');
                      }}
                    >
                      <Copy className="w-3.5 h-3.5 mr-1" />
                      Salin Tautan
                    </Button>
                    {canEdit && onUseInPost && (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          onUseInPost(selectedPreview.url);
                          setSelectedPreview(null);
                        }}
                      >
                        <Send className="w-3.5 h-3.5 mr-1" />
                        Pakai di Postingan
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

      {/* Single Delete Confirmation Dialog */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="bg-white rounded-lg p-5 max-w-sm w-full space-y-3 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-rose-600 font-semibold text-sm">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Hapus Berkas dari Galeri?</span>
            </div>
            <p className="text-xs text-gray-600 leading-relaxed">
              Berkas{' '}
              <strong className="font-mono text-gray-900">
                {deleteTarget.originalFileName || deleteTarget.filename}
              </strong>{' '}
              akan dihapus permanen dari server. Tindakan ini tidak dapat dibatalkan.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button size="sm" variant="secondary" onClick={() => setDeleteTarget(null)}>
                Batal
              </Button>
              <Button size="sm" variant="danger" onClick={handleConfirmDelete}>
                Hapus Permanen
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Selected Files Bulk Delete Dialog */}
      {confirmSelectedDeleteOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !bulkDeletingSelected && setConfirmSelectedDeleteOpen(false)}
        >
          <div
            className="bg-white rounded-lg p-5 max-w-sm w-full space-y-3 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-rose-600 font-semibold text-sm">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Hapus {selectedFilenames.length} Berkas Terpilih?</span>
            </div>
            <p className="text-xs text-gray-600 leading-relaxed">
              Sebanyak <strong className="text-gray-900">{selectedFilenames.length} berkas</strong> (
              <span className="font-mono">{formatBytes(selectedBytes)}</span>) akan dihapus permanen
              dari penyimpanan server.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={bulkDeletingSelected}
                onClick={() => setConfirmSelectedDeleteOpen(false)}
              >
                Batal
              </Button>
              <Button
                size="sm"
                variant="danger"
                isLoading={bulkDeletingSelected}
                onClick={() => void handleConfirmBulkDeleteSelected()}
              >
                Hapus Permanen
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Delete by Criteria Modal */}
      {criteriaModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !bulkDeletingCriteria && setCriteriaModalOpen(false)}
        >
          <div
            className="bg-white rounded-xl border border-gray-200 shadow-2xl max-w-lg w-full overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
              <div className="flex items-center gap-2 text-rose-700 font-semibold text-sm">
                <SlidersHorizontal className="w-4 h-4 shrink-0" />
                <span>Hapus Media Berdasarkan Kriteria</span>
              </div>
              <button
                type="button"
                disabled={bulkDeletingCriteria}
                onClick={() => setCriteriaModalOpen(false)}
                aria-label="Tutup dialog hapus media berdasarkan kriteria"
                title="Tutup"
                className="p-1 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Jenis Media</span>
                  <select
                    value={bulkCriteria.kind || 'all'}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({
                        ...prev,
                        kind: e.target.value as MediaLibraryCriteria['kind'],
                      }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">Semua Jenis</option>
                    <option value="image">Foto</option>
                    <option value="video">Video & Rekaman VC</option>
                    <option value="document">Dokumen</option>
                    <option value="audio">Audio & Rekaman Telepon</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Saluran</span>
                  <select
                    value={bulkCriteria.channel || 'all'}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({
                        ...prev,
                        channel: e.target.value,
                        sessionName: 'all',
                      }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">Semua Saluran</option>
                    {availableChannels.map((ch) => (
                      <option key={ch} value={ch}>
                        {CHANNEL_BADGES[ch]?.label || ch}
                      </option>
                    ))}
                    <option value="DIRECT">Unggahan Langsung</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Sesi Kanal</span>
                  <select
                    value={bulkCriteria.sessionName || 'all'}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({ ...prev, sessionName: e.target.value }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white font-mono text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">Semua Sesi</option>
                    {availableSessions.map((sess) => (
                      <option key={sess} value={sess}>
                        {sess}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Sumber Berkas</span>
                  <select
                    value={bulkCriteria.source || 'all'}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({ ...prev, source: e.target.value }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">Semua Sumber</option>
                    {Object.entries(SOURCE_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>
                        {lbl}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Usia Berkas Minimum</span>
                  <select
                    value={bulkCriteria.olderThanDays ? String(bulkCriteria.olderThanDays) : ''}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({
                        ...prev,
                        olderThanDays: e.target.value ? Number(e.target.value) : undefined,
                      }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Kapan saja (semua tanggal)</option>
                    <option value="7">Lebih lama dari 7 hari</option>
                    <option value="14">Lebih lama dari 14 hari</option>
                    <option value="30">Lebih lama dari 30 hari</option>
                    <option value="90">Lebih lama dari 90 hari</option>
                    <option value="180">Lebih lama dari 180 hari</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="font-medium text-gray-700 block">Ukuran Minimum</span>
                  <select
                    value={bulkCriteria.minSizeMb ? String(bulkCriteria.minSizeMb) : ''}
                    onChange={(e) =>
                      setBulkCriteria((prev) => ({
                        ...prev,
                        minSizeMb: e.target.value ? Number(e.target.value) : undefined,
                      }))
                    }
                    className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Semua ukuran</option>
                    <option value="1">Minimal 1 MB</option>
                    <option value="5">Minimal 5 MB</option>
                    <option value="10">Minimal 10 MB</option>
                    <option value="25">Minimal 25 MB</option>
                  </select>
                </label>
              </div>

              <label className="space-y-1 block">
                <span className="font-medium text-gray-700 block">Kata Kunci Nama / Pengirim</span>
                <input
                  type="text"
                  value={bulkCriteria.q || ''}
                  onChange={(e) => setBulkCriteria((prev) => ({ ...prev, q: e.target.value }))}
                  placeholder="Misal: rekaman-vc, .mp4, atau nama kontak"
                  className="w-full h-8 px-2.5 rounded-md border border-gray-200 bg-white text-gray-800 focus:outline-none focus:border-indigo-500"
                />
              </label>

              {/* Dry-run Preview Box */}
              <div
                className={`rounded-lg border p-3 space-y-1.5 ${
                  criteriaPreview && criteriaPreview.count > 0
                    ? 'bg-rose-50/70 border-rose-200 text-rose-900'
                    : 'bg-slate-50 border-slate-200 text-slate-700'
                }`}
              >
                {criteriaPreviewLoading ? (
                  <div className="space-y-1.5 animate-pulse">
                    <div className="h-3.5 w-48 rounded bg-slate-200" />
                    <div className="h-2.5 w-64 rounded bg-slate-200" />
                  </div>
                ) : criteriaPreview ? (
                  <>
                    <div className="flex items-center justify-between gap-2 font-semibold">
                      <span>
                        Ditemukan {criteriaPreview.count.toLocaleString('id-ID')} berkas cocok
                      </span>
                      <span className="font-mono">{formatBytes(criteriaPreview.totalBytes)}</span>
                    </div>
                    {criteriaPreview.sampleFilenames.length > 0 && (
                      <div className="text-[11px] text-slate-600 space-y-0.5">
                        <div>Contoh berkas yang akan dihapus:</div>
                        <ul className="list-disc pl-4 font-mono truncate space-y-0.5">
                          {criteriaPreview.sampleFilenames.slice(0, 5).map((name, i) => (
                            <li key={i} className="truncate">
                              {name}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                ) : (
                  <span>Menghitung berkas yang cocok...</span>
                )}
              </div>

              {!hasAnyActiveCriteria(bulkCriteria) &&
                criteriaPreview &&
                criteriaPreview.count > 0 && (
                  <label className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmAllEmptyCriteria}
                      onChange={(e) => setConfirmAllEmptyCriteria(e.target.checked)}
                      className="mt-0.5 rounded border-amber-400 text-rose-600 focus:ring-rose-500"
                    />
                    <span className="text-[11px] leading-snug">
                      Tidak ada filter kriteria yang dipilih. Centang kotak ini bila Anda yakin ingin
                      menghapus seluruh <strong>{criteriaPreview.count} berkas</strong> di galeri.
                    </span>
                  </label>
                )}
            </div>

            <div className="px-4 py-3 bg-gray-50 border-t border-gray-200 flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={bulkDeletingCriteria}
                onClick={() => {
                  setBulkCriteria(DEFAULT_BULK_CRITERIA);
                  setConfirmAllEmptyCriteria(false);
                }}
                className="text-xs font-medium text-gray-600 hover:text-gray-900"
              >
                Reset Kriteria
              </button>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={bulkDeletingCriteria}
                  onClick={() => setCriteriaModalOpen(false)}
                >
                  Batal
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  isLoading={bulkDeletingCriteria}
                  disabled={
                    criteriaPreviewLoading ||
                    !criteriaPreview ||
                    criteriaPreview.count === 0 ||
                    (!hasAnyActiveCriteria(bulkCriteria) && !confirmAllEmptyCriteria)
                  }
                  onClick={() => void handleConfirmBulkDeleteCriteria()}
                >
                  Hapus {criteriaPreview?.count || 0} Berkas
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default MediaLibrary;
