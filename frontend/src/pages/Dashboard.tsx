import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Users,
  Send,
  CheckCircle2,
  Eye,
  AlertCircle,
  Cake,
  Clock,
  ArrowUpRight,
  TrendingUp,
  MessageSquare,
  Star,
  ShieldCheck,
  Smartphone,
  Download,
  ChevronDown,
  ChevronRight,
  X,
  BarChart3,
  EyeOff,
  FolderKanban,
  ExternalLink,
  RotateCw,
  ArrowUpDown,
  Filter,
  SlidersHorizontal,
  Lock,
  Globe2,
  Bot,
  Award,
  UserCheck,
} from 'lucide-react';
import StatCard from '../components/StatCard';
import { CallAnalyticsPanel } from '../features/calling/CallAnalyticsPanel';
import { Button } from '../components/ui/Button';
import { useToast } from '../components/ui/ToastProvider';
import { LoadingState, ErrorState, EmptyState } from '../components/ui/StateBlocks';
import api from '../services/api';
import { subscribeLiveEvent } from '../services/liveEvents';
import { hasPerm, isMenuUnlockedByLicense, getMenuLockReason } from '../lib/permissions';
import {
  AuthStatus,
  ConversationNavigationTarget,
  DashboardDrilldownKind,
  DashboardStats,
  LicenseInfo,
} from '../types';

interface DrilldownModalState {
  title: string;
  subtitle?: string;
  kind: DashboardDrilldownKind;
  filter: string;
  value?: string;
  shortcutTab?: string;
  shortcutLabel?: string;
  loading: boolean;
  error?: string | null;
  totalMatched: number;
  items: any[];
  search: string;
}

interface DashboardProps {
  currentUser?: AuthStatus['user'] | null;
  licenseInfo?: LicenseInfo | null;
  onOpenPlans?: () => void;
  onNavigate: (tab: string, target?: ConversationNavigationTarget) => void;
}

function formatDurationShort(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '-';
  if (seconds < 60) return `${seconds} dtk`;
  const mins = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}d` : `${mins} mnt`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}j ${remMin}m` : `${hours} jam`;
}

const KNOWN_OMNICHANNEL_CONFIG: Record<
  string,
  { label: string; shortLabel: string; badgeCls: string; dotCls: string }
> = {
  WHATSAPP: {
    label: 'WhatsApp (WAHA)',
    shortLabel: 'WhatsApp',
    badgeCls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotCls: 'bg-emerald-500',
  },
  WHATSAPP_CLOUD: {
    label: 'WhatsApp Cloud API',
    shortLabel: 'WA Cloud',
    badgeCls: 'bg-teal-50 text-teal-700 border-teal-200',
    dotCls: 'bg-teal-500',
  },
  INSTAGRAM: {
    label: 'Instagram Direct',
    shortLabel: 'Instagram',
    badgeCls: 'bg-pink-50 text-pink-700 border-pink-200',
    dotCls: 'bg-pink-500',
  },
  TELEGRAM: {
    label: 'Telegram Bot & Chat',
    shortLabel: 'Telegram',
    badgeCls: 'bg-sky-50 text-sky-700 border-sky-200',
    dotCls: 'bg-sky-500',
  },
  FACEBOOK: {
    label: 'Facebook Messenger',
    shortLabel: 'Facebook',
    badgeCls: 'bg-blue-50 text-blue-700 border-blue-200',
    dotCls: 'bg-blue-500',
  },
  THREADS: {
    label: 'Threads Replies & Mentions',
    shortLabel: 'Threads',
    badgeCls: 'bg-slate-50 text-slate-700 border-slate-200',
    dotCls: 'bg-slate-700',
  },
};

function getChannelInfo(channelName?: string | null) {
  const norm = (channelName || 'WHATSAPP').toUpperCase().trim();
  return (
    KNOWN_OMNICHANNEL_CONFIG[norm] || {
      label: norm,
      shortLabel: norm,
      badgeCls: 'bg-gray-50 text-gray-700 border-gray-200',
      dotCls: 'bg-gray-400',
    }
  );
}

export const Dashboard: React.FC<DashboardProps> = ({
  currentUser,
  licenseInfo,
  onOpenPlans,
  onNavigate,
}) => {
  const canExportCsv = hasPerm(currentUser, 'dashboard.export');
  const canAccessContacts = hasPerm(currentUser, 'contacts');
  const canSendBroadcast = hasPerm(currentUser, 'broadcasts') && hasPerm(currentUser, 'broadcasts.send');
  const toast = useToast();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<string>('all');
  const [selectedSession, setSelectedSession] = useState<string>('all');
  const [selectedChannel, setSelectedChannel] = useState<string>('all');
  const [agentSortKey, setAgentSortKey] = useState<'count' | 'resolved' | 'frt' | 'res' | 'sla' | 'csat'>('count');
  const [agentSortDir, setAgentSortDir] = useState<'asc' | 'desc'>('desc');
  const [exportingType, setExportingType] = useState<'agents' | 'conversations' | 'broadcasts' | null>(null);
  const [showCsatDetailsModal, setShowCsatDetailsModal] = useState(false);
  const [expandedCriterionKey, setExpandedCriterionKey] = useState<string | null>(null);
  const [expandedReviewId, setExpandedReviewId] = useState<string | null>(null);
  const [expandedAgentName, setExpandedAgentName] = useState<string | null>(null);
  const [mobileSections, setMobileSections] = useState<Record<string, boolean>>({});
  const isMobileSectionOpen = (key: string) => Boolean(mobileSections[key]);
  const toggleMobileSection = (key: string) =>
    setMobileSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const [drilldown, setDrilldown] = useState<DrilldownModalState | null>(null);
  const loadSeqRef = useRef(0);
  const drilldownSeqRef = useRef(0);

  const openDrilldown = async (opts: {
    title: string;
    subtitle?: string;
    kind: DashboardDrilldownKind;
    filter: string;
    value?: string;
    shortcutTab?: string;
    shortcutLabel?: string;
    searchQuery?: string;
  }) => {
    const seq = ++drilldownSeqRef.current;
    const q = opts.searchQuery ?? '';
    setDrilldown({
      title: opts.title,
      subtitle: opts.subtitle,
      kind: opts.kind,
      filter: opts.filter,
      value: opts.value,
      shortcutTab: opts.shortcutTab,
      shortcutLabel: opts.shortcutLabel,
      loading: true,
      error: null,
      totalMatched: 0,
      items: [],
      search: q,
    });
    try {
      const res = await api.getDashboardDrilldown({
        kind: opts.kind,
        filter: opts.filter,
        value: opts.value,
        q: q || undefined,
        period: period !== 'all' ? period : undefined,
        session: selectedSession !== 'all' ? selectedSession : undefined,
        channel: selectedChannel !== 'all' ? selectedChannel : undefined,
      });
      if (seq !== drilldownSeqRef.current) return;
      setDrilldown((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              totalMatched: res.totalMatched,
              items: res.items || [],
            }
          : null
      );
    } catch (err: any) {
      if (seq !== drilldownSeqRef.current) return;
      setDrilldown((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: err.response?.data?.error || err.message || 'Gagal memuat detail data',
            }
          : null
      );
    }
  };

  const handleExport = async (type: 'agents' | 'conversations' | 'broadcasts') => {
    setExportingType(type);
    try {
      await api.downloadDashboardExport(type, {
        period: period !== 'all' ? period : undefined,
        session: selectedSession !== 'all' ? selectedSession : undefined,
        channel: selectedChannel !== 'all' ? selectedChannel : undefined,
      });
      toast.success('Laporan CSV berhasil diunduh');
    } catch {
      toast.error('Gagal mengunduh laporan CSV');
    } finally {
      setExportingType(null);
    }
  };

  const loadData = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!silent) setIsRefreshing(true);
    try {
      const data = await api.getDashboardStats({
        period: period !== 'all' ? period : undefined,
        session: selectedSession !== 'all' ? selectedSession : undefined,
        channel: selectedChannel !== 'all' ? selectedChannel : undefined,
      });
      if (seq !== loadSeqRef.current) return;
      setStats(data);
      setError(null);
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setError(err.response?.data?.error || err.message || 'Gagal memuat statistik dashboard');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [period, selectedSession, selectedChannel]);

  useEffect(() => {
    loadData();
    const unsubTracking = subscribeLiveEvent('tracking:update', () => {
      void loadData(true);
    });
    const unsubConv = subscribeLiveEvent('conversations:update', () => {
      void loadData(true);
    });
    const unsubWaha = subscribeLiveEvent('waha:status', () => {
      void loadData(true);
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadData(true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        void loadData(true);
      }
    }, 30_000);
    return () => {
      unsubTracking();
      unsubConv();
      unsubWaha();
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(interval);
    };
  }, [loadData]);

  const summary = stats?.summary || {
    totalContacts: 0,
    totalCampaigns: 0,
    totalRecipients: 0,
    pending: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    deliveryRate: 0,
    readRate: 0,
    birthdayTodayCount: 0,
  };

  const convAnalytics = stats?.conversationAnalytics || {
    totalConversations: 0,
    openCount: 0,
    pendingCount: 0,
    resolvedCount: 0,
    unansweredCount: 0,
    todayInboundCount: 0,
    todayOutboundCount: 0,
    avgFirstResponseSeconds: null,
    avgResolutionSeconds: null,
    slaTargetSeconds: 900,
    slaMeasuredCount: 0,
    slaMetCount: 0,
    slaBreachedCount: 0,
    slaComplianceRate: null,
    csatCount: 0,
    csatAverage: null,
    csatDistribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    csatByCriterion: [],
    csatByProfile: [],
    recentCsat: [],
    bySession: [],
  };

  const availableSessions = Array.from(
    new Set((convAnalytics.bySession || []).map((s) => s.session).filter(Boolean))
  );
  const availableChannels = Array.from(
    new Set((convAnalytics.byChannel || []).map((c) => c.channel).filter(Boolean))
  );

  const channelOptionsList = useMemo(() => {
    const set = new Set<string>();
    availableChannels.forEach((c) => set.add(c.toUpperCase()));
    (stats?.summary?.connectedChannels || []).forEach((c) => set.add(c.channel.toUpperCase()));
    ['WHATSAPP', 'WHATSAPP_CLOUD', 'INSTAGRAM', 'TELEGRAM', 'FACEBOOK', 'THREADS'].forEach((k) =>
      set.add(k)
    );
    return Array.from(set).map((k) => ({
      id: k,
      label: getChannelInfo(k).label,
      shortLabel: getChannelInfo(k).shortLabel,
    }));
  }, [availableChannels, stats?.summary?.connectedChannels]);

  if (loading && !stats) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-8">
        <LoadingState message="Memuat ringkasan analitik CRM..." />
      </div>
    );
  }

  if (error && !stats) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-8">
        <ErrorState message={error} onRetry={loadData} />
      </div>
    );
  }

  const periodLabelMap: Record<string, string> = {
    all: 'Semua Waktu',
    today: 'Hari Ini',
    '7d': '7 Hari Terakhir',
    '30d': '30 Hari Terakhir',
    month: 'Bulan Ini',
  };

  const getPeriodSubtitle = (defaultText: string) => {
    if (period === 'today') return 'Aktivitas Hari Ini (WIB)';
    if (period === '7d') return '7 Hari Terakhir';
    if (period === '30d') return '30 Hari Terakhir';
    if (period === 'month') return 'Bulan Ini (WIB)';
    return defaultText;
  };

  const handleAgentSort = (key: 'count' | 'resolved' | 'frt' | 'res' | 'sla' | 'csat') => {
    if (agentSortKey === key) {
      setAgentSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setAgentSortKey(key);
      setAgentSortDir(key === 'frt' || key === 'res' ? 'asc' : 'desc');
    }
  };

  const sortedAgents = [...(convAnalytics.byAgent || [])].sort((a, b) => {
    let diff = 0;
    if (agentSortKey === 'count') diff = (b.count || 0) - (a.count || 0);
    else if (agentSortKey === 'resolved') diff = (b.resolvedCount || 0) - (a.resolvedCount || 0);
    else if (agentSortKey === 'frt') {
      const aVal = a.avgFrtSeconds ?? 999999;
      const bVal = b.avgFrtSeconds ?? 999999;
      diff = aVal - bVal;
    } else if (agentSortKey === 'res') {
      const aVal = a.avgResolutionSeconds ?? 999999;
      const bVal = b.avgResolutionSeconds ?? 999999;
      diff = aVal - bVal;
    } else if (agentSortKey === 'sla') diff = (b.slaRate ?? -1) - (a.slaRate ?? -1);
    else if (agentSortKey === 'csat') diff = (b.avgCsat ?? 0) - (a.avgCsat ?? 0);
    return agentSortDir === 'asc' ? -diff : diff;
  });

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div className="min-w-0">
          <h1 className="text-base sm:text-lg font-semibold text-gray-900">Ringkasan Aktivitas CRM</h1>
          <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5">
            Klik kartu, bagan, atau baris untuk melihat rincian data.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 shrink-0">
          {canExportCsv && (
            <div className="inline-flex items-center justify-between sm:justify-start rounded-md border border-gray-200 bg-white divide-x divide-gray-200 overflow-hidden w-full sm:w-auto">
              <button
                type="button"
                onClick={() => void handleExport('conversations')}
                disabled={exportingType !== null}
                title="Ekspor Laporan Percakapan & SLA (CSV)"
                className="flex-1 sm:flex-none h-8 sm:h-9 px-2.5 text-[11px] sm:text-xs font-medium text-gray-700 hover:bg-gray-50 inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-gray-500" />
                <span>CSV Chat</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExport('agents')}
                disabled={exportingType !== null}
                title="Ekspor Laporan Performa Agent (CSV)"
                className="flex-1 sm:flex-none h-8 sm:h-9 px-2.5 text-[11px] sm:text-xs font-medium text-gray-700 hover:bg-gray-50 inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
              >
                <span>Agent</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExport('broadcasts')}
                disabled={exportingType !== null}
                title="Ekspor Laporan Broadcast (CSV)"
                className="flex-1 sm:flex-none h-8 sm:h-9 px-2.5 text-[11px] sm:text-xs font-medium text-gray-700 hover:bg-gray-50 inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
              >
                <span>Broadcast</span>
              </button>
            </div>
          )}
          {(canAccessContacts || canSendBroadcast) && (
            <div className="grid grid-cols-2 sm:inline-flex items-center gap-2">
              {canAccessContacts && (
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => onNavigate('contacts')}
                  className="justify-center"
                >
                  Kelola Pelanggan
                </Button>
              )}
              {canSendBroadcast && (
                <Button
                  variant="primary"
                  size="md"
                  onClick={() => onNavigate('broadcasts')}
                  className={`justify-center ${!canAccessContacts ? 'col-span-2 sm:col-span-1' : ''}`}
                >
                  Kirim Siaran Baru
                </Button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Operator Filter Toolbar */}
      <div className="bg-white border border-gray-200 rounded-lg p-2.5 sm:p-3 flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {/* Period selector (horizontally scrollable on narrow mobile screens) */}
          <div className="w-full sm:w-auto overflow-x-auto pb-0.5 sm:pb-0">
            <div className="inline-flex items-center rounded-md border border-gray-200 bg-gray-50/80 p-0.5 text-xs min-w-max">
              {[
                { id: 'all', label: 'Semua Waktu' },
                { id: 'today', label: 'Hari Ini' },
                { id: '7d', label: '7 Hari' },
                { id: '30d', label: '30 Hari' },
                { id: 'month', label: 'Bulan Ini' },
              ].map((p) => {
                const active = period === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setPeriod(p.id)}
                    className={`h-8 sm:h-7 px-2.5 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-white text-indigo-700 shadow-sm font-semibold'
                        : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Omnichannel Channel filter dropdown */}
          <div className="inline-flex items-center gap-1.5 text-xs flex-1 sm:flex-none min-w-[140px]">
            <Globe2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
            <select
              value={selectedChannel}
              onChange={(e) => setSelectedChannel(e.target.value)}
              className="h-9 sm:h-7 w-full sm:w-auto px-2 py-0.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-800 focus:outline-none focus:border-indigo-500"
            >
              <option value="all">Semua Channel</option>
              {channelOptionsList.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.label}
                </option>
              ))}
            </select>
          </div>

          {/* Session filter dropdown for WAHA sessions */}
          {availableSessions.length > 0 && (
            <div className="inline-flex items-center gap-1.5 text-xs flex-1 sm:flex-none min-w-[140px]">
              <Smartphone className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <select
                value={selectedSession}
                onChange={(e) => setSelectedSession(e.target.value)}
                className="h-9 sm:h-7 w-full sm:w-auto px-2 py-0.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-800 focus:outline-none focus:border-indigo-500"
              >
                <option value="all">Semua Sesi / Akun WA</option>
                {availableSessions.map((s) => (
                  <option key={s} value={s}>
                    Sesi: {s}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Reset Filters button if any non-default filter is set */}
          {(period !== 'all' || selectedSession !== 'all' || selectedChannel !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setPeriod('all');
                setSelectedSession('all');
                setSelectedChannel('all');
              }}
              className="text-xs text-rose-600 hover:text-rose-700 font-medium px-2 py-1 rounded hover:bg-rose-50 transition-colors"
            >
              Reset Filter
            </button>
          )}
        </div>

        <div className="flex items-center justify-between md:justify-end gap-2 text-xs text-gray-500">
          <span className="text-[11px] font-mono text-gray-400">
            {isRefreshing ? 'Memperbarui...' : 'Auto-refresh live'}
          </span>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={isRefreshing}
            title="Segarkan data statistik"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
          >
            <RotateCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-indigo-600' : 'text-gray-500'}`} />
            <span>Segarkan</span>
          </button>
        </div>
      </div>

      {/* KPI Stat Cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-7 gap-2.5 sm:gap-4">
        <StatCard
          title="Total Pelanggan"
          value={summary.totalContacts}
          subtitle={
            summary.groupContactsCount
              ? `+ ${summary.groupContactsCount} grup percakapan`
              : 'Database kontak aktif seluruh channel'
          }
          icon={Users}
          color="indigo"
          onClick={() =>
            void openDrilldown({
              title: 'Daftar Pelanggan CRM',
              subtitle: 'Kontak pelanggan aktif di seluruh channel (di luar grup)',
              kind: 'contacts',
              filter: 'all',
              shortcutTab: 'contacts',
              shortcutLabel: 'Buka Menu Pelanggan',
            })
          }
        />
        <StatCard
          title="Siaran Terkirim"
          value={summary.sent}
          subtitle={getPeriodSubtitle('Pesan siaran keluar')}
          icon={Send}
          color="blue"
          onClick={() =>
            void openDrilldown({
              title: 'Detail Pesan Siaran Terkirim',
              subtitle: 'Seluruh penerima siaran yang telah diproses keluar',
              kind: 'recipients',
              filter: 'sent',
              shortcutTab: 'tracking',
              shortcutLabel: 'Buka Tracking Live',
            })
          }
        />
        <StatCard
          title="Lead Sampai"
          value={summary.delivered}
          subtitle={summary.deliveryRate > 0 ? `Delivery rate ${summary.deliveryRate}%` : getPeriodSubtitle('Pesan tersampaikan ke channel')}
          icon={CheckCircle2}
          color="emerald"
          trend={{ value: `${summary.deliveryRate}%`, positive: true }}
          onClick={() =>
            void openDrilldown({
              title: 'Detail Pesan Tersampaikan (Delivered)',
              subtitle: 'Penerima dengan status pesan tersampaikan',
              kind: 'recipients',
              filter: 'delivered',
              shortcutTab: 'tracking',
              shortcutLabel: 'Buka Tracking Live',
            })
          }
        />
        <StatCard
          title="Lead Dibaca"
          value={summary.read}
          subtitle={summary.readRate > 0 ? `Read rate ${summary.readRate}%` : getPeriodSubtitle('Pesan telah dibuka / dibaca')}
          icon={Eye}
          color="purple"
          trend={{ value: `${summary.readRate}%`, positive: true }}
          onClick={() =>
            void openDrilldown({
              title: 'Detail Pesan Dibaca (Read)',
              subtitle: 'Penerima yang telah membuka dan membaca pesan',
              kind: 'recipients',
              filter: 'read',
              shortcutTab: 'tracking',
              shortcutLabel: 'Buka Tracking Live',
            })
          }
        />
        <StatCard
          title="Respon Masuk"
          value={summary.totalCampaignResponses || 0}
          subtitle={
            (summary.campaignResponseRate || 0) > 0
              ? `Response rate ${summary.campaignResponseRate}%`
              : getPeriodSubtitle('Balasan di semua channel')
          }
          icon={MessageSquare}
          color="indigo"
          trend={
            (summary.campaignResponseRate || 0) > 0
              ? { value: `${summary.campaignResponseRate}%`, positive: true }
              : undefined
          }
          onClick={() =>
            void openDrilldown({
              title: 'Detail Respon Siaran Masuk',
              subtitle: 'Lead / pelanggan yang membalas pesan setelah menerima siaran kampanye di semua channel',
              kind: 'campaign_responses',
              filter: 'responded',
              shortcutTab: 'conversations',
              shortcutLabel: 'Buka Obrolan CRM',
            })
          }
        />
        <StatCard
          title="Gagal Terkirim"
          value={summary.failed}
          subtitle={getPeriodSubtitle('Nomor tidak valid / error')}
          icon={AlertCircle}
          color="rose"
          onClick={() =>
            void openDrilldown({
              title: 'Detail Pengiriman Gagal',
              subtitle: 'Daftar nomor & pesan error pengiriman siaran',
              kind: 'recipients',
              filter: 'failed',
              shortcutTab: 'tracking',
              shortcutLabel: 'Buka Tracking Live',
            })
          }
        />
        <StatCard
          title="Ultah Hari Ini"
          value={summary.birthdayTodayCount}
          subtitle="Penerima otomatis"
          icon={Cake}
          color="amber"
          className="col-span-2 md:col-span-3 xl:col-span-1"
          onClick={() =>
            void openDrilldown({
              title: 'Pelanggan Berulang Tahun Hari Ini',
              subtitle: 'Kontak dengan tanggal lahir hari ini (Asia/Jakarta)',
              kind: 'contacts',
              filter: 'birthday_today',
              shortcutTab: 'birthday',
              shortcutLabel: 'Pengaturan Otomasi Ultah',
            })
          }
        />
      </div>

      {/* Delivery & Birthday Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5 sm:gap-5">
        <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5">
          <div className="flex items-center justify-between mb-3 sm:mb-4 gap-2">
            <div className="min-w-0">
              <h3 className="font-semibold text-gray-900 text-sm">
                Tingkat Keberhasilan Pengiriman
              </h3>
              <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5">
                Klik batang progres atau kotak metrik untuk rincian penerima
              </p>
            </div>
          </div>

          <div className="space-y-4">
            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Detail Pesan Tersampaikan (Delivered)',
                  subtitle: `Delivery rate ${summary.deliveryRate}% (${summary.delivered} pesan)`,
                  kind: 'recipients',
                  filter: 'delivered',
                  shortcutTab: 'tracking',
                  shortcutLabel: 'Buka Tracking Live',
                })
              }
              className="w-full text-left group rounded-md p-1.5 -m-1.5 hover:bg-emerald-50/40 transition-colors cursor-pointer"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs font-medium mb-1.5">
                <span className="text-gray-600 group-hover:text-emerald-800 min-w-0">Pesan Tersampaikan (Delivered)</span>
                <span className="text-emerald-700 font-semibold tabular-nums inline-flex items-center gap-1 shrink-0">
                  {summary.deliveryRate}% ({summary.delivered} pesan)
                  <ChevronRight className="w-3 h-3 opacity-60" />
                </span>
              </div>
              <div className="w-full bg-gray-100 rounded h-2 overflow-hidden">
                <div
                  className="bg-emerald-600 h-2 rounded transition-all duration-300"
                  style={{ width: `${Math.min(100, summary.deliveryRate)}%` }}
                />
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Detail Pesan Dibaca (Read Receipts)',
                  subtitle: `Read rate ${summary.readRate}% (${summary.read} pesan)`,
                  kind: 'recipients',
                  filter: 'read',
                  shortcutTab: 'tracking',
                  shortcutLabel: 'Buka Tracking Live',
                })
              }
              className="w-full text-left group rounded-md p-1.5 -m-1.5 hover:bg-indigo-50/40 transition-colors cursor-pointer"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs font-medium mb-1.5">
                <span className="text-gray-600 group-hover:text-indigo-800 min-w-0">Pesan Dibaca (Read Receipts)</span>
                <span className="text-indigo-700 font-semibold tabular-nums inline-flex items-center gap-1 shrink-0">
                  {summary.readRate}% ({summary.read} pesan)
                  <ChevronRight className="w-3 h-3 opacity-60" />
                </span>
              </div>
              <div className="w-full bg-gray-100 rounded h-2 overflow-hidden">
                <div
                  className="bg-indigo-600 h-2 rounded transition-all duration-300"
                  style={{ width: `${Math.min(100, summary.readRate)}%` }}
                />
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Detail Respon Masuk (Inbound Responses)',
                  subtitle: `Response rate ${summary.campaignResponseRate || 0}% (${summary.totalCampaignResponses || 0} pesan balasan)`,
                  kind: 'campaign_responses',
                  filter: 'responded',
                  shortcutTab: 'conversations',
                  shortcutLabel: 'Buka Obrolan CRM',
                })
              }
              className="w-full text-left group rounded-md p-1.5 -m-1.5 hover:bg-purple-50/40 transition-colors cursor-pointer"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs font-medium mb-1.5">
                <span className="text-gray-600 group-hover:text-purple-800 min-w-0">Tingkat Balasan Masuk (Response Rate)</span>
                <span className="text-purple-700 font-semibold tabular-nums inline-flex items-center gap-1 shrink-0">
                  {summary.campaignResponseRate || 0}% ({summary.totalCampaignResponses || 0} lead)
                  <ChevronRight className="w-3 h-3 opacity-60" />
                </span>
              </div>
              <div className="w-full bg-gray-100 rounded h-2 overflow-hidden">
                <div
                  className="bg-purple-600 h-2 rounded transition-all duration-300"
                  style={{ width: `${Math.min(100, summary.campaignResponseRate || 0)}%` }}
                />
              </div>
            </button>

            <div className="pt-3 border-t border-gray-200 grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-2.5 text-center text-xs">
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Detail Penerima Status Terkirim',
                    kind: 'recipients',
                    filter: 'sent',
                    shortcutTab: 'tracking',
                    shortcutLabel: 'Buka Tracking',
                  })
                }
                className="bg-gray-50 hover:bg-gray-100 border border-gray-200 p-2 sm:p-2.5 rounded-md min-w-0 transition-colors cursor-pointer"
              >
                <span className="block text-gray-500 text-[10px] sm:text-[11px] truncate">Terkirim</span>
                <span className="font-bold text-gray-900 tabular-nums">{summary.sent}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Detail Penerima Centang Dua',
                    kind: 'recipients',
                    filter: 'delivered',
                    shortcutTab: 'tracking',
                    shortcutLabel: 'Buka Tracking',
                  })
                }
                className="bg-gray-50 hover:bg-gray-100 border border-gray-200 p-2 sm:p-2.5 rounded-md min-w-0 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center justify-center gap-1 text-gray-500 text-[10px] sm:text-[11px] truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                  Centang Dua
                </span>
                <span className="block font-bold text-gray-900 tabular-nums">{summary.delivered}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Detail Penerima Centang Biru',
                    kind: 'recipients',
                    filter: 'read',
                    shortcutTab: 'tracking',
                    shortcutLabel: 'Buka Tracking',
                  })
                }
                className="bg-gray-50 hover:bg-gray-100 border border-gray-200 p-2 sm:p-2.5 rounded-md min-w-0 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center justify-center gap-1 text-gray-500 text-[10px] sm:text-[11px] truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 shrink-0" />
                  Centang Biru
                </span>
                <span className="block font-bold text-gray-900 tabular-nums">{summary.read}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Detail Penerima Membalas Siaran',
                    kind: 'campaign_responses',
                    filter: 'responded',
                    shortcutTab: 'conversations',
                    shortcutLabel: 'Buka Obrolan CRM',
                  })
                }
                className="bg-gray-50 hover:bg-gray-100 border border-gray-200 p-2 sm:p-2.5 rounded-md min-w-0 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center justify-center gap-1 text-gray-500 text-[10px] sm:text-[11px] truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-purple-500 shrink-0" />
                  Membalas
                </span>
                <span className="block font-bold text-purple-700 tabular-nums">{summary.totalCampaignResponses || 0}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 flex flex-col justify-between space-y-4">
          <div className="space-y-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-1.5 flex-wrap">
                  <span>Otomasi Ulang Tahun</span>
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                      summary.birthdayEnabled
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-gray-50 text-gray-600 border-gray-200'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        summary.birthdayEnabled ? 'bg-emerald-500' : 'bg-gray-400'
                      }`}
                    />
                    {summary.birthdayEnabled ? 'Aktif' : 'Nonaktif'}
                  </span>
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  Ucapan personal terjadwal &amp; analitik cakupan tanggal lahir pelanggan
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('birthday')}
                className="text-xs text-indigo-600 hover:text-indigo-700 font-medium inline-flex items-center gap-0.5 shrink-0 cursor-pointer"
              >
                Pengaturan <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Daftar Pelanggan Berulang Tahun Hari Ini',
                  kind: 'contacts',
                  filter: 'birthday_today',
                  shortcutTab: 'birthday',
                  shortcutLabel: 'Kelola Ucapan Ultah',
                })
              }
              className="w-full text-left group rounded-md p-2.5 bg-gray-50/80 hover:bg-indigo-50/50 border border-gray-200/90 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs sm:text-sm font-semibold text-gray-900 group-hover:text-indigo-700 transition-colors">
                  {summary.birthdayTodayCount > 0
                    ? `${summary.birthdayTodayCount} Pelanggan Berulang Tahun Hari Ini`
                    : 'Belum Ada Pelanggan Ulang Tahun Hari Ini'}
                </span>
                <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-indigo-600 shrink-0" />
              </div>
              <p className="text-[11px] text-gray-500 mt-0.5 leading-relaxed">
                Sistem memeriksa tanggal lahir setiap pagi dan mengirim ucapan personal otomatis dengan jeda aman.
              </p>
            </button>

            <div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs font-medium mb-1.5">
                <span className="text-gray-600 min-w-0">Kelengkapan Tanggal Lahir Pelanggan</span>
                <span className="text-indigo-700 font-semibold tabular-nums shrink-0">
                  {summary.birthdayCoverageRate ?? 0}% ({summary.birthdayWithDateCount ?? 0}/{summary.totalContacts})
                </span>
              </div>
              <div className="w-full bg-gray-100 rounded h-2 overflow-hidden">
                <div
                  className="bg-indigo-600 h-2 rounded transition-all duration-300"
                  style={{ width: `${Math.min(100, summary.birthdayCoverageRate ?? 0)}%` }}
                />
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-gray-200 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
              <div className="bg-gray-50 border border-gray-200 p-2 rounded-md min-w-0">
                <span className="block text-gray-500 text-[10px] truncate">Terdata Tgl Lahir</span>
                <span className="font-bold text-gray-900 font-mono tabular-nums">
                  {summary.birthdayWithDateCount ?? 0}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Daftar Pelanggan Berulang Tahun Hari Ini',
                    kind: 'contacts',
                    filter: 'birthday_today',
                    shortcutTab: 'birthday',
                    shortcutLabel: 'Kelola Ucapan Ultah',
                  })
                }
                className="bg-gray-50 hover:bg-indigo-50/50 border border-gray-200 p-2 rounded-md min-w-0 transition-colors cursor-pointer"
              >
                <span className="block text-gray-500 text-[10px] truncate">Ultah Hari Ini</span>
                <span className="font-bold text-indigo-700 font-mono tabular-nums">
                  {summary.birthdayTodayCount}
                </span>
              </button>
              <div className="bg-gray-50 border border-gray-200 p-2 rounded-md min-w-0">
                <span className="block text-gray-500 text-[10px] truncate">Ultah Bulan Ini</span>
                <span className="font-bold text-gray-900 font-mono tabular-nums">
                  {summary.birthdayThisMonthCount ?? 0}
                </span>
              </div>
              <div className="bg-gray-50 border border-gray-200 p-2 rounded-md min-w-0">
                <span className="block text-gray-500 text-[10px] truncate">Jadwal Harian</span>
                <span className="font-bold text-gray-900 font-mono tabular-nums">
                  {summary.birthdaySendTime || '08:00'} WIB
                </span>
              </div>
            </div>
            <div className="flex justify-end">
              <Button variant="secondary" size="sm" onClick={() => onNavigate('birthday')}>
                Lihat Daftar Ulang Tahun
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* 7-Day Activity Trend & Contact Categories */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5 sm:gap-5">
        <div className="lg:col-span-2 bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3 sm:space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold text-gray-900 text-sm">
                Tren Aktivitas 7 Hari Terakhir
              </h3>
              <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5">
                Tap batang hari untuk melihat detail percakapan atau siaran
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] sm:text-[11px] text-gray-600">
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-sm bg-indigo-600" /> Obrolan Dinilai
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-sm bg-slate-300" /> Non-Penilaian
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Siaran / Outbound
              </span>
            </div>
          </div>

          {!summary.activityTrend7d || summary.activityTrend7d.length === 0 ? (
            <EmptyState
              title="Belum ada data tren"
              description="Aktivitas percakapan dan siaran dalam 7 hari terakhir akan muncul di sini."
            />
          ) : (() => {
            const maxVal = Math.max(
              1,
              ...summary.activityTrend7d.map((d) =>
                Math.max(d.conversationsAssessed + d.conversationsExcluded, d.broadcastSent)
              )
            );
            return (
              <div className="grid grid-cols-7 gap-1 sm:gap-2 pt-1 sm:pt-2">
                {summary.activityTrend7d.map((day) => {
                  const totalConv = day.conversationsAssessed + day.conversationsExcluded;
                  const convPct = Math.round((totalConv / maxVal) * 100);
                  const assessedShare =
                    totalConv > 0 ? Math.round((day.conversationsAssessed / totalConv) * 100) : 0;
                  const bcastPct = Math.round((day.broadcastSent / maxVal) * 100);
                  return (
                    <div key={day.date} className="flex flex-col items-center gap-1 sm:gap-1.5 min-w-0">
                      <div className="w-full h-24 sm:h-32 flex items-end justify-center gap-1 sm:gap-1.5 px-0.5 sm:px-1 bg-gray-50/70 rounded-md border border-gray-100 py-1.5 sm:py-2">
                        <button
                          type="button"
                          onClick={() =>
                            void openDrilldown({
                              title: `Obrolan Masuk Tanggal ${day.label}`,
                              subtitle: `${day.conversationsAssessed} dinilai • ${day.conversationsExcluded} non-penilaian/grup`,
                              kind: 'conversations',
                              filter: 'date',
                              value: day.date,
                              shortcutTab: 'conversations',
                              shortcutLabel: 'Buka Live Chat',
                            })
                          }
                          title={`${day.label}: ${day.conversationsAssessed} chat dinilai, ${day.conversationsExcluded} non-penilaian (Klik untuk detail)`}
                          className="w-2.5 sm:w-5 h-full flex flex-col justify-end rounded-t overflow-hidden hover:opacity-85 cursor-pointer group"
                        >
                          <div
                            style={{ height: `${Math.max(totalConv > 0 ? 8 : 2, convPct)}%` }}
                            className="w-full flex flex-col justify-end bg-slate-300 rounded-t transition-all"
                          >
                            <div
                              style={{ height: `${assessedShare}%` }}
                              className="w-full bg-indigo-600 transition-all"
                            />
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void openDrilldown({
                              title: `Pengiriman Siaran Tanggal ${day.label}`,
                              subtitle: `${day.broadcastSent} terkirim • ${day.broadcastRead} dibaca`,
                              kind: 'recipients',
                              filter: 'date',
                              value: day.date,
                              shortcutTab: 'tracking',
                              shortcutLabel: 'Buka Tracking',
                            })
                          }
                          title={`${day.label}: ${day.broadcastSent} pesan siaran dikirim (${day.broadcastRead} dibaca). Klik untuk detail.`}
                          className="w-2.5 sm:w-5 h-full flex flex-col justify-end rounded-t overflow-hidden hover:opacity-85 cursor-pointer"
                        >
                          <div
                            style={{ height: `${Math.max(day.broadcastSent > 0 ? 8 : 2, bcastPct)}%` }}
                            className="w-full bg-emerald-500 rounded-t transition-all"
                          />
                        </button>
                      </div>
                      <div className="text-center leading-tight min-w-0 w-full">
                        <span className="text-[11px] font-medium text-gray-700 block truncate">
                          {day.label}
                        </span>
                        <span className="text-[11px] font-mono text-gray-400 tabular-nums block truncate">
                          {totalConv}/{day.broadcastSent}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>

        <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => toggleMobileSection('categories')}
              className="sm:pointer-events-none flex-1 min-w-0 text-left flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-1.5">
                  <span className="truncate">Kategori Pelanggan</span>
                  <span className="sm:hidden px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-mono">
                    {summary.contactCategories?.length || 0}
                  </span>
                </h3>
                <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5 hidden sm:block">
                  Klik kategori untuk melihat daftar kontak
                </p>
              </div>
              <span className="sm:hidden text-[11px] text-indigo-600 font-medium inline-flex items-center gap-0.5 shrink-0">
                <span>{isMobileSectionOpen('categories') ? 'Tutup' : 'Detail'}</span>
                {isMobileSectionOpen('categories') ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('contacts')}
              className="text-xs text-indigo-600 hover:text-indigo-700 font-medium shrink-0"
            >
              Kelola
            </button>
          </div>

          <div className={`${isMobileSectionOpen('categories') ? 'block' : 'hidden sm:block'}`}>
            {!summary.contactCategories || summary.contactCategories.length === 0 ? (
              <EmptyState
                title="Belum ada kontak"
                description="Tambahkan atau sinkronkan kontak pelanggan dari berbagai channel untuk melihat distribusi kategori."
              />
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {summary.contactCategories.map((cat) => {
                  const pct =
                    summary.totalContacts > 0
                      ? Math.round((cat.count / summary.totalContacts) * 100)
                      : 0;
                  return (
                    <button
                      key={cat.category}
                      type="button"
                      onClick={() =>
                        void openDrilldown({
                          title: `Kontak Kategori: ${cat.category}`,
                          subtitle: `${cat.count} kontak (${pct}% dari total pelanggan)`,
                          kind: 'contacts',
                          filter: 'category',
                          value: cat.category,
                          shortcutTab: 'contacts',
                          shortcutLabel: 'Buka Daftar Kontak',
                        })
                      }
                      className="w-full text-left p-2 rounded-md border border-gray-200 hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-gray-800 truncate">{cat.category}</span>
                        <span className="font-mono font-semibold text-gray-900 shrink-0 tabular-nums inline-flex items-center gap-1">
                          {cat.count} <span className="text-[10px] text-gray-400">({pct}%)</span>
                          <ChevronRight className="w-3 h-3 text-gray-400" />
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 rounded-full"
                          style={{ width: `${Math.max(3, pct)}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Voice & video call analytics with customer experience ratings */}
      <CallAnalyticsPanel period={period} channel={selectedChannel} session={selectedSession} />

      {/* Chatwoot-style Conversation, SLA & CSAT Analytics */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5 sm:gap-5">
        <div className="lg:col-span-2 bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-3 sm:space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold text-gray-900 text-sm">
                Analitik Percakapan &amp; SLA Live Chat
              </h3>
              <p className="text-xs text-gray-500 mt-0.5">
                Metrik pelanggan dinilai (target SLA &le;{' '}
                {Math.max(1, Math.round((convAnalytics.slaTargetSeconds || 900) / 60))} mnt)
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(convAnalytics.excludedCount || 0) > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    void openDrilldown({
                      title: 'Percakapan Non-Penilaian & Grup Chat',
                      subtitle: `${convAnalytics.excludedCount} obrolan dikecualikan dari SLA/CSAT (${convAnalytics.groupCount || 0} Grup Chat)`,
                      kind: 'conversations',
                      filter: 'excluded',
                      shortcutTab: 'conversations',
                      shortcutLabel: 'Buka Live Chat',
                    })
                  }
                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-200 transition-colors cursor-pointer"
                >
                  <EyeOff className="w-3 h-3" />
                  <span>{convAnalytics.excludedCount} Non-Penilaian</span>
                  {(convAnalytics.groupCount || 0) > 0 && (
                    <span className="text-slate-600 font-semibold">({convAnalytics.groupCount} Grup)</span>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigate('conversations')}
                className="text-xs text-indigo-600 hover:text-indigo-700 font-medium flex items-center gap-0.5 shrink-0"
              >
                Buka Live Chat <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs items-stretch">
            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Detail First Response Time (FRT)',
                  subtitle: 'Daftar percakapan beserta kecepatan respon awal agen',
                  kind: 'conversations',
                  filter: 'frt',
                  shortcutTab: 'conversations',
                  shortcutLabel: 'Buka Live Chat',
                })
              }
              className="h-full flex flex-col justify-between p-3 rounded-md bg-gray-50 hover:bg-indigo-50/40 border border-gray-200 hover:border-indigo-300 text-left transition-colors cursor-pointer"
            >
              <div>
                <span className="text-[11px] text-gray-500 block">Rata-rata Respon Awal</span>
                <span className="text-base font-bold text-gray-900 font-mono tabular-nums mt-0.5 block">
                  {formatDurationShort(convAnalytics.avgFirstResponseSeconds)}
                </span>
              </div>
              <span className="text-[10px] text-indigo-600 inline-flex items-center gap-0.5 mt-1.5">
                First Response Time <ChevronRight className="w-2.5 h-2.5" />
              </span>
            </button>
            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Detail Waktu Penyelesaian (Resolution)',
                  subtitle: 'Daftar percakapan yang telah selesai beserta durasinya',
                  kind: 'conversations',
                  filter: 'resolved_time',
                  shortcutTab: 'conversations',
                  shortcutLabel: 'Buka Live Chat',
                })
              }
              className="h-full flex flex-col justify-between p-3 rounded-md bg-gray-50 hover:bg-indigo-50/40 border border-gray-200 hover:border-indigo-300 text-left transition-colors cursor-pointer"
            >
              <div>
                <span className="text-[11px] text-gray-500 block">Rata-rata Penyelesaian</span>
                <span className="text-base font-bold text-gray-900 font-mono tabular-nums mt-0.5 block">
                  {formatDurationShort(convAnalytics.avgResolutionSeconds)}
                </span>
              </div>
              <span className="text-[10px] text-indigo-600 inline-flex items-center gap-0.5 mt-1.5">
                Resolution Time <ChevronRight className="w-2.5 h-2.5" />
              </span>
            </button>
            <div className="h-full flex flex-col justify-between p-3 rounded-md bg-gray-50 border border-gray-200">
              <button
                type="button"
                onClick={() =>
                  void openDrilldown({
                    title: 'Percakapan Memenuhi Target SLA',
                    subtitle: `${convAnalytics.slaMetCount} dari ${convAnalytics.slaMeasuredCount} obrolan direspons tepat waktu`,
                    kind: 'conversations',
                    filter: 'sla_met',
                    shortcutTab: 'conversations',
                    shortcutLabel: 'Buka Live Chat',
                  })
                }
                className="text-left w-full hover:opacity-80 cursor-pointer"
              >
                <span className="text-[11px] text-gray-500 block">
                  Kepatuhan SLA
                </span>
                <span className="text-base font-bold text-gray-900 font-mono tabular-nums mt-0.5 block">
                  {convAnalytics.slaComplianceRate !== null
                    ? `${convAnalytics.slaComplianceRate}%`
                    : '-'}
                </span>
              </button>
              <div className="flex items-center justify-between gap-1 text-[10px] mt-1.5">
                <span className="text-gray-500">
                  {convAnalytics.slaMetCount}/{convAnalytics.slaMeasuredCount} tepat waktu
                </span>
                {convAnalytics.slaBreachedCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      void openDrilldown({
                        title: 'Percakapan Melewati Batas SLA',
                        subtitle: 'Obrolan yang respons pertamanya melebihi target SLA',
                        kind: 'conversations',
                        filter: 'sla_breached',
                        shortcutTab: 'conversations',
                        shortcutLabel: 'Buka Live Chat',
                      })
                    }
                    className="text-rose-700 font-semibold hover:underline cursor-pointer"
                  >
                    {convAnalytics.slaBreachedCount} telat
                  </button>
                )}
              </div>
            </div>
            <div className="h-full flex flex-col justify-between p-3 rounded-md bg-gray-50 border border-gray-200">
              <div>
                <span className="text-[11px] text-gray-500 block">Status Percakapan</span>
                <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] font-semibold tabular-nums">
                <button
                  type="button"
                  onClick={() =>
                    void openDrilldown({
                      title: 'Percakapan Status OPEN',
                      kind: 'conversations',
                      filter: 'open',
                      shortcutTab: 'conversations',
                      shortcutLabel: 'Buka Live Chat',
                    })
                  }
                  className="text-blue-700 hover:underline cursor-pointer"
                >
                  {convAnalytics.openCount} Open
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void openDrilldown({
                      title: 'Percakapan Status PENDING',
                      kind: 'conversations',
                      filter: 'pending',
                      shortcutTab: 'conversations',
                      shortcutLabel: 'Buka Live Chat',
                    })
                  }
                  className="text-amber-700 hover:underline cursor-pointer"
                >
                  {convAnalytics.pendingCount} Wait
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void openDrilldown({
                      title: 'Percakapan Status RESOLVED',
                      kind: 'conversations',
                      filter: 'resolved',
                      shortcutTab: 'conversations',
                      shortcutLabel: 'Buka Live Chat',
                    })
                  }
                  className="text-emerald-700 hover:underline cursor-pointer"
                >
                  {convAnalytics.resolvedCount} Done
                </button>
                </div>
              </div>
              <div className="flex items-center justify-between gap-1 text-[10px] mt-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void openDrilldown({
                      title: 'Semua Percakapan Customer (Dinilai)',
                      kind: 'conversations',
                      filter: 'assessed',
                      shortcutTab: 'conversations',
                      shortcutLabel: 'Buka Live Chat',
                    })
                  }
                  className="text-indigo-700/80 hover:underline cursor-pointer truncate"
                >
                  Total {convAnalytics.totalConversations} dinilai
                </button>
                {(convAnalytics.unansweredCount || 0) > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      void openDrilldown({
                        title: 'Percakapan Open Belum Dibalas',
                        subtitle: 'Daftar obrolan yang sedang menunggu balasan pertama dari agen',
                        kind: 'conversations',
                        filter: 'unanswered',
                        shortcutTab: 'conversations',
                        shortcutLabel: 'Buka Live Chat',
                      })
                    }
                    className="text-rose-600 font-semibold hover:underline shrink-0 cursor-pointer"
                    title="Obrolan open yang belum dibalas agen"
                  >
                    {convAnalytics.unansweredCount} belum dibalas
                  </button>
                )}
              </div>
              {((convAnalytics.todayInboundCount || 0) > 0 || (convAnalytics.todayOutboundCount || 0) > 0) && (
                <div className="text-[10px] text-gray-500 pt-1 mt-1 border-t border-indigo-100 flex items-center justify-between">
                  <span>Hari Ini:</span>
                  <span className="font-mono text-indigo-900 font-medium">
                    +{convAnalytics.todayInboundCount || 0} masuk / {convAnalytics.todayOutboundCount || 0} keluar
                  </span>
                </div>
              )}
            </div>
          </div>

          {((convAnalytics.byChannel && convAnalytics.byChannel.length > 0) || convAnalytics.bySession.length > 0) && (
            <div className="pt-2.5 sm:pt-3 border-t border-gray-200 space-y-3">
              <button
                type="button"
                onClick={() => toggleMobileSection('channels')}
                className="sm:hidden w-full flex items-center justify-between gap-2 py-1 text-left text-xs font-semibold text-gray-800"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Globe2 className="w-3.5 h-3.5 text-indigo-600" />
                  <span>Distribusi Channel &amp; Sesi Omnichannel</span>
                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-mono">
                    {(convAnalytics.byChannel?.length || 0) + convAnalytics.bySession.length}
                  </span>
                </span>
                <span className="text-[11px] font-medium text-indigo-600 inline-flex items-center gap-0.5">
                  <span>{isMobileSectionOpen('channels') ? 'Tutup' : 'Detail'}</span>
                  {isMobileSectionOpen('channels') ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>

              <div className={`${isMobileSectionOpen('channels') ? 'space-y-4' : 'hidden sm:block sm:space-y-4'}`}>
                {/* 1. Channel Omnichannel (First-class citizen) */}
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-[11px] font-semibold text-gray-800 inline-flex items-center gap-1.5">
                      <Globe2 className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Distribusi &amp; Performa per Channel Omnichannel</span>
                    </span>
                    <span className="text-[10px] text-gray-400">Klik kartu untuk melihat rincian chat</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {(() => {
                      const channelList = convAnalytics.byChannel && convAnalytics.byChannel.length > 0
                        ? convAnalytics.byChannel
                        : [{ channel: 'WHATSAPP', count: convAnalytics.totalConversations, openCount: convAnalytics.openCount, pendingCount: convAnalytics.pendingCount, resolvedCount: convAnalytics.resolvedCount, slaRate: convAnalytics.slaComplianceRate, csatCount: convAnalytics.csatCount, avgCsat: convAnalytics.csatAverage }];

                      return channelList.map((ch) => {
                        const info = getChannelInfo(ch.channel);
                        return (
                          <button
                            key={ch.channel}
                            type="button"
                            onClick={() =>
                              void openDrilldown({
                                title: `Percakapan Channel ${info.label}`,
                                subtitle: `${ch.count} obrolan dinilai • ${ch.resolvedCount} selesai${ch.slaRate !== null && ch.slaRate !== undefined ? ` • SLA ${ch.slaRate}%` : ''}`,
                                kind: 'conversations',
                                filter: 'channel',
                                value: ch.channel,
                                shortcutTab: 'conversations',
                                shortcutLabel: 'Buka Live Chat',
                              })
                            }
                            className="flex flex-col justify-between p-3 rounded-lg border border-gray-200 bg-white hover:border-indigo-400 hover:shadow-sm transition-all text-left cursor-pointer group"
                          >
                            <div className="flex items-center justify-between gap-2 mb-2">
                              <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border inline-flex items-center gap-1.5 ${info.badgeCls}`}>
                                <span className={`w-1.5 h-1.5 rounded-full ${info.dotCls}`} />
                                <span>{info.shortLabel}</span>
                              </span>
                              <ChevronRight className="w-3.5 h-3.5 text-gray-400 group-hover:text-indigo-600 transition-colors" />
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-xs pt-1 border-t border-gray-100">
                              <div>
                                <span className="text-[10px] text-gray-400 block">Total Chat</span>
                                <strong className="font-mono text-gray-900 font-bold">{ch.count}</strong>
                                <span className="text-[10px] text-emerald-600 ml-1">({ch.resolvedCount} selesai)</span>
                              </div>
                              <div className="text-right">
                                <span className="text-[10px] text-gray-400 block">Kepatuhan SLA</span>
                                {ch.slaRate !== null && ch.slaRate !== undefined ? (
                                  <strong className="font-mono text-slate-800 font-semibold">{ch.slaRate}%</strong>
                                ) : (
                                  <span className="text-[10px] text-gray-400 font-mono">-</span>
                                )}
                              </div>
                            </div>

                            {ch.avgCsat !== null && (
                              <div className="mt-2 pt-1.5 border-t border-gray-50 flex items-center justify-between text-[11px]">
                                <span className="text-gray-500 text-[10px]">Skor CSAT</span>
                                <span className="inline-flex items-center gap-0.5 text-amber-700 font-bold font-mono">
                                  <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                                  {ch.avgCsat} <span className="text-[9px] text-gray-400 font-normal">({ch.csatCount})</span>
                                </span>
                              </div>
                            )}
                          </button>
                        );
                      });
                    })()}
                  </div>
                </div>

                {/* 2. Sesi WhatsApp & Sub-Akun Terhubung */}
                {convAnalytics.bySession.length > 0 && (
                  <div className="pt-3 border-t border-gray-100">
                    <span className="text-[11px] font-semibold text-gray-600 block mb-2">
                      Sesi WhatsApp &amp; Nomor Aktif ({convAnalytics.bySession.length} sesi)
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {convAnalytics.bySession.map((sess) => (
                        <button
                          key={sess.session}
                          type="button"
                          onClick={() =>
                            void openDrilldown({
                              title: `Percakapan Sesi: ${sess.session}`,
                              subtitle: `${sess.count} obrolan dinilai • ${sess.resolvedCount} selesai${sess.slaRate !== null && sess.slaRate !== undefined ? ` • SLA ${sess.slaRate}%` : ''}`,
                              kind: 'conversations',
                              filter: 'session',
                              value: sess.session,
                              shortcutTab: 'conversations',
                              shortcutLabel: 'Buka Live Chat',
                            })
                          }
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md border border-gray-200 bg-gray-50/60 hover:border-indigo-300 hover:bg-indigo-50/30 text-xs transition-colors cursor-pointer"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <Smartphone className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            <span className="font-mono text-[11px] font-medium text-gray-800 truncate">
                              {sess.session}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums shrink-0">
                            <span className="text-gray-700 font-semibold">{sess.count} chat</span>
                            <span className="text-emerald-700">({sess.resolvedCount} selesai)</span>
                            {sess.slaRate !== null && sess.slaRate !== undefined && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-white text-slate-700 border border-slate-200">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                SLA {sess.slaRate}%
                              </span>
                            )}
                            {sess.avgCsat !== null && (
                              <span className="inline-flex items-center gap-0.5 text-amber-700 font-semibold">
                                <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                                {sess.avgCsat}
                              </span>
                            )}
                            <ChevronRight className="w-3 h-3 text-gray-400" />
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 flex flex-col justify-between space-y-3 sm:space-y-4">
          <div>
            <div className="flex items-start justify-between gap-2 mb-2.5 sm:mb-3">
              <div>
                <h3 className="font-semibold text-gray-900 text-sm">
                  Hasil Rating CSAT
                </h3>
                <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5">Skor total &amp; rata-rata kepuasan pelanggan</p>
              </div>
              <button
                type="button"
                onClick={() => setShowCsatDetailsModal(true)}
                title="Klik untuk melihat detail nilai per kriteria & target survei"
                className="text-right group rounded-md px-2 py-1 -mr-2 -mt-1 hover:bg-amber-50 transition-colors cursor-pointer shrink-0"
              >
                <span className="text-lg sm:text-xl font-bold text-gray-900 group-hover:text-amber-700 font-mono tabular-nums">
                  {convAnalytics.csatAverage !== null ? convAnalytics.csatAverage.toFixed(2) : '-'}
                </span>
                <span className="text-[11px] text-gray-400 block">
                  / 5.0 ({convAnalytics.csatCount} nilai)
                </span>
                {(convAnalytics.csatByCriterion?.length || 0) > 0 && (
                  <span className="text-[10px] text-indigo-600 font-medium inline-flex items-center gap-0.5 mt-0.5">
                    Rincian kriteria ({convAnalytics.csatByCriterion?.length})
                    <ChevronRight className="w-3 h-3" />
                  </span>
                )}
              </button>
            </div>

            <button
              type="button"
              onClick={() => toggleMobileSection('csat')}
              className="sm:hidden w-full flex items-center justify-between gap-2 py-1.5 px-2.5 rounded-md bg-amber-50/60 border border-amber-200/70 text-[11px] font-medium text-amber-900"
            >
              <span>Sebaran Bintang &amp; Ulasan ({convAnalytics.recentCsat.length})</span>
              <span className="inline-flex items-center gap-0.5 text-indigo-600">
                <span>{isMobileSectionOpen('csat') ? 'Tutup' : 'Detail'}</span>
                {isMobileSectionOpen('csat') ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </span>
            </button>

            <div className={`${isMobileSectionOpen('csat') ? 'mt-2.5 space-y-1.5' : 'hidden sm:block sm:space-y-1.5'}`}>
              {[5, 4, 3, 2, 1].map((star) => {
                const count = convAnalytics.csatDistribution?.[star] || 0;
                const pct =
                  convAnalytics.csatCount > 0
                    ? Math.round((count / convAnalytics.csatCount) * 100)
                    : 0;
                return (
                  <button
                    key={star}
                    type="button"
                    onClick={() =>
                      void openDrilldown({
                        title: `Respon CSAT Bintang ${star}`,
                        subtitle: `${count} penilaian pelanggan`,
                        kind: 'csat',
                        filter: 'star',
                        value: String(star),
                      })
                    }
                    className="w-full flex items-center gap-2 text-[11px] px-1.5 py-0.5 -mx-1.5 rounded hover:bg-amber-50/70 transition-colors cursor-pointer"
                  >
                    <span className="w-8 font-mono text-gray-600 flex items-center gap-0.5">
                      {star}
                      <Star className="w-2.5 h-2.5 fill-amber-400 text-amber-500" />
                    </span>
                    <div className="flex-1 bg-gray-100 rounded h-1.5 overflow-hidden">
                      <div
                        className="bg-amber-400 h-1.5 rounded transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="w-6 text-right font-mono text-gray-500 tabular-nums">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={`${isMobileSectionOpen('csat') ? 'block pt-3 border-t border-gray-200 space-y-2' : 'hidden sm:block sm:pt-3 sm:border-t sm:border-gray-200 sm:space-y-2'}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-gray-600">Ulasan Terbaru</span>
              {((convAnalytics.csatByCriterion?.length || 0) > 0 || (convAnalytics.csatByProfile?.length || 0) > 0) && (
                <button
                  type="button"
                  onClick={() => setShowCsatDetailsModal(true)}
                  className="text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
                >
                  Lihat Detail Kriteria
                </button>
              )}
            </div>
            {convAnalytics.recentCsat.length === 0 ? (
              <p className="text-[11px] text-gray-400">
                Belum ada ulasan CSAT masuk. Kirim tautan CSAT dari Live Chat CRM.
              </p>
            ) : (
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {convAnalytics.recentCsat.map((item) => {
                  const rowKey = item.id || item.conversationId;
                  const hasDetails = Boolean(item.criteriaDetails && item.criteriaDetails.length > 0);
                  const hasMeta = Boolean(hasDetails || item.profileName || item.agentName || item.conversationStartedAt);
                  const isExpanded = expandedReviewId === rowKey;
                  const scoreVal = item.overallScore ?? item.rating;
                  const openTargetConversation = () => {
                    onNavigate('conversations', {
                      conversationId: item.conversationId,
                      csatToken: item.token || null,
                      csatStartedAt: item.conversationStartedAt || null,
                      csatResolvedAt: item.conversationResolvedAt || null,
                    });
                  };
                  return (
                    <div
                      key={rowKey}
                      onClick={() => {
                        if (hasMeta) {
                          setExpandedReviewId(isExpanded ? null : rowKey);
                        } else {
                          openTargetConversation();
                        }
                      }}
                      className="p-2 rounded bg-amber-50/60 border border-amber-200 text-[11px] cursor-pointer hover:bg-amber-50 transition-colors"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-gray-900 truncate min-w-0 flex-1">
                          {item.contactName}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="inline-flex items-center gap-0.5 font-mono font-semibold text-amber-800">
                            <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                            {typeof scoreVal === 'number' ? scoreVal.toFixed(1).replace(/\.0$/, '') : item.rating}
                            {hasMeta && (
                              isExpanded
                                ? <ChevronDown className="w-3 h-3 ml-0.5 text-amber-700" />
                                : <ChevronRight className="w-3 h-3 ml-0.5 text-amber-700" />
                            )}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openTargetConversation();
                            }}
                            title="Buka Percakapan Terkait di Live Chat CRM"
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[10px] font-medium whitespace-nowrap"
                          >
                            <span>Buka Chat</span>
                            <ArrowUpRight className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      </div>
                      {item.feedback && (
                        <p className="text-gray-600 truncate mt-0.5 italic">"{item.feedback}"</p>
                      )}
                      {isExpanded && (
                        <div className="mt-1.5 pt-1.5 border-t border-amber-200/80 space-y-1 text-[10px]">
                          {(item.profileName || item.agentName) && (
                            <div className="flex flex-wrap items-center justify-between gap-1 text-gray-500">
                              {item.profileName && <span>Target: {item.profileName}</span>}
                              {item.agentName && <span>Agent: {item.agentName}</span>}
                            </div>
                          )}
                          {(item.conversationStartedAt || item.conversationResolvedAt) && (
                            <div className="text-gray-500 font-mono">
                              Sesi:{' '}
                              {item.conversationStartedAt
                                ? new Date(item.conversationStartedAt).toLocaleString('id-ID', {
                                    day: '2-digit',
                                    month: 'short',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : '-'}{' '}
                              →{' '}
                              {item.conversationResolvedAt
                                ? new Date(item.conversationResolvedAt).toLocaleTimeString('id-ID', {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : 'Berlangsung'}
                            </div>
                          )}
                          {hasDetails && (
                            <div className="grid grid-cols-1 gap-0.5">
                              {item.criteriaDetails!.map((cd) => (
                                <div key={cd.key} className="flex items-center justify-between text-gray-700">
                                  <span className="truncate">{cd.label}</span>
                                  <span className="font-mono font-semibold text-amber-900 shrink-0">
                                    {cd.score}/5
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Per-Agent & AI Automation Analytics */}
      {(() => {
        const agentsList = sortedAgents;
        const assignedAgents = agentsList.filter((a) => a.agentName !== 'Belum Ditugaskan');
        const totalAgentChats = agentsList.reduce((acc, a) => acc + (a.count || 0), 0);
        const totalAgentResolved = agentsList.reduce((acc, a) => acc + (a.resolvedCount || 0), 0);
        const totalAgentActiveQueue = agentsList.reduce(
          (acc, a) => acc + (a.openCount || 0) + (a.pendingCount || 0),
          0
        );
        const teamResolutionRate =
          totalAgentChats > 0 ? Math.round((totalAgentResolved / totalAgentChats) * 100) : 0;
        const topPerformer = [...assignedAgents].sort(
          (a, b) =>
            (b.resolvedCount || 0) - (a.resolvedCount || 0) ||
            (b.avgCsat ?? 0) - (a.avgCsat ?? 0) ||
            (a.avgFrtSeconds ?? 999999) - (b.avgFrtSeconds ?? 999999)
        )[0];
        const aiStats = convAnalytics.aiAnalytics || {
          aiRepliesCount: 0,
          aiResolvedCount: 0,
          autoResolvedInactivityCount: 0,
          escalatedCount: 0,
        };
        const totalAutoResolved = (aiStats.aiResolvedCount || 0) + (aiStats.autoResolvedInactivityCount || 0);

        return (
          <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleMobileSection('agents')}
                className="sm:pointer-events-none w-full text-left flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <h3 className="font-semibold text-gray-900 text-sm inline-flex items-center gap-1.5">
                    <span>Analitik Performa Agent &amp; Otomasi AI</span>
                    <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-mono">
                      {assignedAgents.length} agent
                    </span>
                  </h3>
                  <p className="text-xs text-gray-500 mt-0.5 hidden sm:block">
                    Beban kerja, tingkat penyelesaian, kecepatan respon (FRT), kepatuhan SLA, kontribusi AI Agent, dan CSAT per agent.
                  </p>
                </div>
                <span className="sm:hidden text-[11px] text-indigo-600 font-medium inline-flex items-center gap-0.5 shrink-0">
                  <span>{isMobileSectionOpen('agents') ? 'Tutup' : 'Detail'}</span>
                  {isMobileSectionOpen('agents') ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>
            </div>

            {/* 4-Card Agent & AI Analytics Summary Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
              <div className="rounded-md border border-gray-200 bg-gray-50/70 p-2.5 sm:p-3">
                <div className="flex items-center justify-between text-[11px] text-gray-500">
                  <span>Agent Aktif</span>
                  <Users className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="text-lg font-bold text-gray-900 font-mono tabular-nums">
                    {assignedAgents.length}
                  </span>
                  <span className="text-[11px] text-gray-500">
                    ({totalAgentChats} chat ditangani)
                  </span>
                </div>
              </div>

              <div className="rounded-md border border-gray-200 bg-gray-50/70 p-2.5 sm:p-3">
                <div className="flex items-center justify-between text-[11px] text-gray-500">
                  <span>Penyelesaian Tim</span>
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="text-lg font-bold text-emerald-700 font-mono tabular-nums">
                    {teamResolutionRate}%
                  </span>
                  <span className="text-[11px] text-gray-500">
                    ({totalAgentResolved} selesai · {totalAgentActiveQueue} antrean)
                  </span>
                </div>
              </div>

              <div className="rounded-md border border-gray-200 bg-gray-50/70 p-2.5 sm:p-3">
                <div className="flex items-center justify-between text-[11px] text-gray-500">
                  <span>Otomasi AI &amp; Sistem</span>
                  <Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5 flex-wrap">
                  <span className="text-lg font-bold text-gray-900 font-mono tabular-nums">
                    {aiStats.aiRepliesCount}
                  </span>
                  <span className="text-[11px] text-gray-500">
                    balasan AI · {totalAutoResolved} auto-resolve · {aiStats.escalatedCount} eskalasi
                  </span>
                </div>
              </div>

              <div className="rounded-md border border-gray-200 bg-gray-50/70 p-2.5 sm:p-3">
                <div className="flex items-center justify-between text-[11px] text-gray-500">
                  <span>Top Performer</span>
                  <Award className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                </div>
                <div className="mt-1 min-w-0">
                  <div className="text-sm font-bold text-gray-900 truncate">
                    {topPerformer ? topPerformer.agentName : '-'}
                  </div>
                  <div className="text-[11px] text-gray-500 font-mono truncate">
                    {topPerformer
                      ? `${topPerformer.resolvedCount} selesai${
                          topPerformer.avgCsat !== null ? ` · CSAT ${topPerformer.avgCsat}/5` : ''
                        }`
                      : 'Belum ada data agent'}
                  </div>
                </div>
              </div>
            </div>

            {agentsList.length === 0 ? (
              <EmptyState
                title="Belum ada analitik agent pada periode ini"
                description="Setelah tim CS atau Agent AI mulai menangani dan menyelesaikan percakapan pelanggan, metrik beban kerja, FRT, SLA, dan CSAT per agent akan tampil otomatis di sini."
              />
            ) : (
              <>
                <div className={`${isMobileSectionOpen('agents') ? 'mt-2' : 'hidden'} sm:hidden divide-y divide-gray-100 border border-gray-200 rounded-md overflow-hidden`}>
                  {agentsList.map((ag) => {
                    const hasCrit = Boolean(ag.csatCriteria && ag.csatCriteria.length > 0);
                    const isOpen = expandedAgentName === ag.agentName;
                    const resPct = ag.resolutionRate ?? (ag.count > 0 ? Math.round((ag.resolvedCount / ag.count) * 100) : 0);
                    const activeQ = (ag.openCount || 0) + (ag.pendingCount || 0);
                    return (
                      <div key={ag.agentName} className="p-3 bg-white space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <span className="font-semibold text-gray-900 truncate block">{ag.agentName}</span>
                            {activeQ > 0 && (
                              <span className="text-[10px] text-amber-700 font-mono">{activeQ} antrean aktif</span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                void openDrilldown({
                                  title: `Percakapan Agen: ${ag.agentName}`,
                                  subtitle: `${ag.count} obrolan dinilai • SLA ${ag.slaRate !== null ? `${ag.slaRate}%` : '-'}`,
                                  kind: 'conversations',
                                  filter: 'agent',
                                  value: ag.agentName,
                                  shortcutTab: 'conversations',
                                  shortcutLabel: 'Buka Live Chat',
                                })
                              }
                              className="text-[11px] font-medium text-indigo-600 hover:underline"
                            >
                              Detail Chat
                            </button>
                            {hasCrit && (
                              <button
                                type="button"
                                onClick={() => setExpandedAgentName(isOpen ? null : ag.agentName)}
                                className="text-[11px] font-medium text-amber-700 inline-flex items-center gap-0.5"
                              >
                                CSAT
                                {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                          <div className="flex flex-col bg-gray-50 p-1.5 rounded">
                            <span className="text-gray-500 text-[10px]">Obrolan</span>
                            <span className="font-mono font-semibold text-gray-900 tabular-nums">{ag.count}</span>
                          </div>
                          <div className="flex flex-col bg-emerald-50/70 p-1.5 rounded">
                            <span className="text-emerald-700 text-[10px]">Selesai</span>
                            <span className="font-mono font-semibold text-emerald-800 tabular-nums">
                              {ag.resolvedCount} ({resPct}%)
                            </span>
                          </div>
                          <div className="flex flex-col bg-gray-50 p-1.5 rounded">
                            <span className="text-gray-500 text-[10px]">SLA</span>
                            <span className="font-mono font-semibold text-gray-900 tabular-nums">
                              {ag.slaRate !== null ? `${ag.slaRate}%` : '-'}
                            </span>
                          </div>
                          <div className="flex flex-col bg-gray-50 p-1.5 rounded">
                            <span className="text-gray-500 text-[10px]">Respon (FRT)</span>
                            <span className="font-mono font-semibold text-gray-900 tabular-nums">
                              {ag.avgFrtSeconds !== null && ag.avgFrtSeconds !== undefined
                                ? formatDurationShort(ag.avgFrtSeconds)
                                : '-'}
                            </span>
                          </div>
                          <div className="flex flex-col bg-gray-50 p-1.5 rounded">
                            <span className="text-gray-500 text-[10px]">Resolusi</span>
                            <span className="font-mono font-semibold text-gray-900 tabular-nums">
                              {ag.avgResolutionSeconds !== null && ag.avgResolutionSeconds !== undefined
                                ? formatDurationShort(ag.avgResolutionSeconds)
                                : '-'}
                            </span>
                          </div>
                          <div
                            onClick={() => hasCrit && setExpandedAgentName(isOpen ? null : ag.agentName)}
                            className={`flex flex-col bg-amber-50/70 p-1.5 rounded ${
                              hasCrit ? 'cursor-pointer' : ''
                            }`}
                          >
                            <span className="text-amber-800 text-[10px]">CSAT</span>
                            <span className="font-mono font-semibold text-amber-900 tabular-nums">
                              {ag.avgCsat !== null ? `${ag.avgCsat}/5` : '-'}
                            </span>
                          </div>
                        </div>
                        {isOpen && hasCrit && (
                          <div className="p-2 rounded bg-amber-50/50 border border-amber-200 space-y-1 text-[11px]">
                            {ag.csatCriteria!.map((crit) => (
                              <div key={crit.key} className="flex items-center justify-between gap-2">
                                <span className="text-gray-700">{crit.label}</span>
                                <span className="font-mono font-semibold text-amber-900">
                                  {crit.average.toFixed(2)}/5 ({crit.count})
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-gray-200 text-[11px] uppercase text-gray-500">
                        <th className="py-2 pr-3 font-medium">Agent</th>
                        <th className="py-2 px-3 font-medium">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('count')}
                            className="inline-flex items-center gap-1 hover:text-gray-900 cursor-pointer"
                          >
                            <span>Beban Kerja</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                        <th className="py-2 px-3 font-medium">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('resolved')}
                            className="inline-flex items-center gap-1 hover:text-gray-900 cursor-pointer"
                          >
                            <span>Selesai</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                        <th className="py-2 px-3 font-medium">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('frt')}
                            className="inline-flex items-center gap-1 hover:text-gray-900 cursor-pointer"
                            title="Rata-rata kecepatan respon awal agen"
                          >
                            <span>Respon Awal (FRT)</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                        <th className="py-2 px-3 font-medium">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('res')}
                            className="inline-flex items-center gap-1 hover:text-gray-900 cursor-pointer"
                            title="Rata-rata waktu penyelesaian percakapan"
                          >
                            <span>Resolusi</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                        <th className="py-2 px-3 font-medium">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('sla')}
                            className="inline-flex items-center gap-1 hover:text-gray-900 cursor-pointer"
                          >
                            <span>Kepatuhan SLA</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                        <th className="py-2 pl-3 font-medium text-right">
                          <button
                            type="button"
                            onClick={() => handleAgentSort('csat')}
                            className="inline-flex items-center justify-end gap-1 hover:text-gray-900 cursor-pointer w-full"
                          >
                            <span>Rata-rata CSAT</span>
                            <ArrowUpDown className="w-3 h-3 text-gray-400" />
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {agentsList.map((ag) => {
                        const hasCrit = Boolean(ag.csatCriteria && ag.csatCriteria.length > 0);
                        const isOpen = expandedAgentName === ag.agentName;
                        const sharePct =
                          ag.workloadShare ??
                          (totalAgentChats > 0 ? Math.round((ag.count / totalAgentChats) * 100) : 0);
                        const resPct =
                          ag.resolutionRate ??
                          (ag.count > 0 ? Math.round((ag.resolvedCount / ag.count) * 100) : 0);
                        const activeQueue = (ag.openCount || 0) + (ag.pendingCount || 0);
                        const slaBadgeCls =
                          ag.slaRate === null
                            ? 'bg-gray-50 text-gray-500 border-gray-200'
                            : ag.slaRate >= 85
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : ag.slaRate >= 60
                                ? 'bg-amber-50 text-amber-700 border-amber-200'
                                : 'bg-rose-50 text-rose-700 border-rose-200';
                        return (
                          <React.Fragment key={ag.agentName}>
                            <tr
                              onClick={() => hasCrit && setExpandedAgentName(isOpen ? null : ag.agentName)}
                              className={hasCrit ? 'hover:bg-amber-50/40 cursor-pointer' : 'hover:bg-gray-50/70'}
                            >
                              <td className="py-2.5 pr-3 font-medium text-gray-900">
                                <div className="flex items-center gap-1.5">
                                  {hasCrit &&
                                    (isOpen ? (
                                      <ChevronDown className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                                    ) : (
                                      <ChevronRight className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                                    ))}
                                  <span className="truncate">{ag.agentName}</span>
                                  {activeQueue > 0 && (
                                    <span
                                      className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-mono shrink-0"
                                      title={`${ag.openCount || 0} open · ${ag.pendingCount || 0} pending`}
                                    >
                                      {activeQueue} aktif
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-mono">
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void openDrilldown({
                                        title: `Percakapan Agen: ${ag.agentName}`,
                                        subtitle: `${ag.count} obrolan dinilai • SLA ${ag.slaRate !== null ? `${ag.slaRate}%` : '-'}`,
                                        kind: 'conversations',
                                        filter: 'agent',
                                        value: ag.agentName,
                                        shortcutTab: 'conversations',
                                        shortcutLabel: 'Buka Live Chat',
                                      });
                                    }}
                                    className="inline-flex items-center gap-1 text-indigo-700 font-semibold hover:underline cursor-pointer tabular-nums"
                                    title="Lihat daftar obrolan agen ini"
                                  >
                                    <span>{ag.count}</span>
                                    <ChevronRight className="w-3 h-3" />
                                  </button>
                                  <div className="w-14 bg-gray-100 rounded h-1.5 overflow-hidden hidden md:block">
                                    <div
                                      className="bg-indigo-500 h-1.5 rounded"
                                      style={{ width: `${Math.min(100, sharePct)}%` }}
                                    />
                                  </div>
                                  <span className="text-[10px] text-gray-400 tabular-nums hidden md:inline">
                                    {sharePct}%
                                  </span>
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-mono text-emerald-700 tabular-nums">
                                <span className="font-semibold">{ag.resolvedCount}</span>
                                <span className="text-[10px] text-gray-400 ml-1">({resPct}%)</span>
                              </td>
                              <td className="py-2.5 px-3 font-mono text-gray-700 tabular-nums">
                                {ag.avgFrtSeconds !== null && ag.avgFrtSeconds !== undefined
                                  ? formatDurationShort(ag.avgFrtSeconds)
                                  : '-'}
                              </td>
                              <td className="py-2.5 px-3 font-mono text-gray-700 tabular-nums">
                                {ag.avgResolutionSeconds !== null && ag.avgResolutionSeconds !== undefined
                                  ? formatDurationShort(ag.avgResolutionSeconds)
                                  : '-'}
                              </td>
                              <td className="py-2.5 px-3 font-mono tabular-nums">
                                <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-semibold border ${slaBadgeCls}`}>
                                  {ag.slaRate !== null ? `${ag.slaRate}%` : '-'}
                                </span>
                              </td>
                              <td className="py-2.5 pl-3 font-mono text-right tabular-nums">
                                {ag.avgCsat !== null ? (
                                  <span
                                    className={`inline-flex items-center justify-end gap-1 ${
                                      hasCrit ? 'text-indigo-700 font-semibold underline decoration-dotted' : 'text-gray-900 font-semibold'
                                    }`}
                                  >
                                    <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                                    {ag.avgCsat}/5{ag.csatCount ? ` (${ag.csatCount})` : ''}
                                  </span>
                                ) : (
                                  <span className="text-gray-400">-</span>
                                )}
                              </td>
                            </tr>
                            {isOpen && hasCrit && (
                              <tr className="bg-amber-50/40">
                                <td colSpan={7} className="px-4 py-2.5">
                                  <div className="flex flex-wrap gap-2">
                                    {ag.csatCriteria!.map((crit) => (
                                      <div
                                        key={crit.key}
                                        className="px-2.5 py-1 rounded bg-white border border-amber-200 text-[11px] flex items-center gap-2"
                                      >
                                        <span className="text-gray-700 font-medium">{crit.label}:</span>
                                        <span className="font-mono font-bold text-amber-800 inline-flex items-center gap-0.5">
                                          <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                                          {crit.average.toFixed(2)}/5
                                        </span>
                                        <span className="text-[10px] text-gray-400">({crit.count})</span>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        );
      })()}

      {/* Campaigns & Activity Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5 sm:gap-5">
        <div className="lg:col-span-2 bg-white rounded-lg border border-gray-200 overflow-hidden">
          <div className="px-3.5 sm:px-5 py-3 sm:py-4 border-b border-gray-200 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => toggleMobileSection('campaigns')}
              className="sm:pointer-events-none flex-1 min-w-0 text-left flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <h3 className="font-semibold text-gray-900 text-sm inline-flex items-center gap-1.5">
                  <span className="truncate">Kampanye Siaran Terakhir</span>
                  <span className="sm:hidden px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-mono shrink-0">
                    {stats?.recentCampaigns?.length || 0}
                  </span>
                </h3>
                <p className="text-xs text-gray-500 mt-0.5 hidden sm:block">Progres pengiriman dan respons penerima</p>
              </div>
              <span className="sm:hidden text-[11px] text-indigo-600 font-medium inline-flex items-center gap-0.5 shrink-0">
                <span>{isMobileSectionOpen('campaigns') ? 'Tutup' : 'Detail'}</span>
                {isMobileSectionOpen('campaigns') ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('broadcasts')}
              className="text-xs text-indigo-600 hover:text-indigo-700 font-medium flex items-center gap-1 shrink-0"
            >
              Lihat Semua <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className={`${isMobileSectionOpen('campaigns') ? 'divide-y divide-gray-200' : 'hidden sm:block sm:divide-y sm:divide-gray-200'}`}>
            {!stats?.recentCampaigns || stats.recentCampaigns.length === 0 ? (
              <EmptyState
                title="Belum ada kampanye siaran"
                description="Buat kampanye siaran pertama Anda untuk mulai mengirim pesan ke pelanggan."
              />
            ) : (
              stats.recentCampaigns.map((camp) => {
                const total = camp.totalCount || 1;
                const percentSent = Math.round((camp.sentCount / total) * 100);
                const percentDelivered = Math.round((camp.deliveredCount / total) * 100);
                const percentRead = Math.round((camp.readCount / total) * 100);

                return (
                  <div
                    key={camp.id}
                    onClick={() =>
                      void openDrilldown({
                        title: `Detail Kampanye: ${camp.title}`,
                        subtitle: `${camp.totalCount} target • Terkirim ${camp.sentCount} • Sampai ${camp.deliveredCount} • Dibaca ${camp.readCount}`,
                        kind: 'recipients',
                        filter: 'campaign',
                        value: camp.id,
                        shortcutTab: 'tracking',
                        shortcutLabel: 'Buka Tracking Live',
                      })
                    }
                    className="p-4 hover:bg-indigo-50/30 transition-colors cursor-pointer"
                  >
                    <div className="flex items-start justify-between gap-3 mb-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-gray-900 text-sm truncate">
                            {camp.title}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-gray-100 text-gray-700 border border-gray-200">
                            {camp.type}
                          </span>
                          {camp.respondedCount !== undefined && camp.respondedCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">
                              Respon: {camp.respondedCount} lead ({camp.responseRate || 0}%)
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 line-clamp-1 mt-0.5">
                          {camp.messageTemplate}
                        </p>
                      </div>

                      <span
                        className={`shrink-0 px-2 py-0.5 rounded text-[11px] font-semibold border ${
                          camp.status === 'COMPLETED'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : camp.status === 'PROCESSING'
                            ? 'bg-blue-50 text-blue-700 border-blue-200'
                            : camp.status === 'SCHEDULED'
                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                            : 'bg-gray-100 text-gray-700 border-gray-200'
                        }`}
                      >
                        {camp.status}
                      </span>
                    </div>

                    <div className="w-full bg-gray-100 h-2 rounded overflow-hidden flex">
                      <div
                        className="bg-indigo-600 h-2 transition-all"
                        style={{ width: `${percentRead}%` }}
                        title={`Dibaca: ${camp.readCount}`}
                      />
                      <div
                        className="bg-emerald-600 h-2 transition-all"
                        style={{ width: `${Math.max(0, percentDelivered - percentRead)}%` }}
                        title={`Sampai: ${camp.deliveredCount}`}
                      />
                      <div
                        className="bg-blue-500 h-2 transition-all"
                        style={{ width: `${Math.max(0, percentSent - Math.max(percentDelivered, percentRead))}%` }}
                        title={`Terkirim: ${camp.sentCount}`}
                      />
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500 tabular-nums">
                      <span>
                        Total: <strong className="text-gray-900">{camp.totalCount}</strong> kontak
                      </span>
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-emerald-700">
                          Terkirim: <strong>{camp.sentCount}</strong>
                        </span>
                        <span className="text-blue-700">
                          Sampai: <strong>{camp.deliveredCount}</strong>
                        </span>
                        <span className="text-indigo-700">
                          Dibaca: <strong>{camp.readCount}</strong>
                        </span>
                        <span className="text-purple-700">
                          Respon: <strong>{camp.respondedCount || 0}</strong> ({camp.responseRate || 0}%)
                        </span>
                        {camp.respondedCount !== undefined && camp.respondedCount > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void openDrilldown({
                                title: `Respon Kampanye: ${camp.title}`,
                                subtitle: `Daftar lead yang membalas setelah menerima "${camp.title}" (${camp.respondedCount} lead)`,
                                kind: 'campaign_responses',
                                filter: 'responded',
                                value: camp.id,
                                shortcutTab: 'conversations',
                                shortcutLabel: 'Buka Obrolan CRM',
                              });
                            }}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-100 hover:bg-purple-200 text-purple-800 transition-colors cursor-pointer"
                          >
                            <MessageSquare className="w-2.5 h-2.5" />
                            <span>Lihat Respon</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="bg-white rounded-lg border border-gray-200 overflow-hidden flex flex-col">
          <div className="px-3.5 sm:px-5 py-3 sm:py-4 border-b border-gray-200 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => toggleMobileSection('activity')}
              className="sm:pointer-events-none flex-1 min-w-0 text-left flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <h3 className="font-semibold text-gray-900 text-sm inline-flex items-center gap-1.5">
                  <span className="truncate">Aktivitas Terakhir</span>
                  <span className="sm:hidden px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-mono shrink-0">
                    {stats?.recentActivity?.length || 0}
                  </span>
                </h3>
                <p className="text-xs text-gray-500 mt-0.5 hidden sm:block">Event pengiriman real-time</p>
              </div>
              <span className="sm:hidden text-[11px] text-indigo-600 font-medium inline-flex items-center gap-0.5 shrink-0">
                <span>{isMobileSectionOpen('activity') ? 'Tutup' : 'Detail'}</span>
                {isMobileSectionOpen('activity') ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (!isMenuUnlockedByLicense('tracking', licenseInfo)) {
                  toast.info(getMenuLockReason('tracking', licenseInfo?.plan).description);
                  onOpenPlans?.();
                  return;
                }
                onNavigate('tracking');
              }}
              className="text-xs text-indigo-600 hover:text-indigo-700 font-medium shrink-0 inline-flex items-center gap-1"
            >
              {!isMenuUnlockedByLicense('tracking', licenseInfo) && (
                <Lock className="w-3 h-3 text-amber-500 shrink-0" />
              )}
              <span>Lihat Detail</span>
            </button>
          </div>

          <div className={`${isMobileSectionOpen('activity') ? 'p-3.5 sm:p-4 space-y-2.5 flex-1 overflow-y-auto max-h-[380px]' : 'hidden sm:block sm:p-4 sm:space-y-2.5 sm:flex-1 sm:overflow-y-auto sm:max-h-[380px]'}`}>
            {!stats?.recentActivity || stats.recentActivity.length === 0 ? (
              <EmptyState title="Belum ada aktivitas" description="Log pengiriman terbaru akan tampil di sini." />
            ) : (
              stats.recentActivity.map((act) => {
                const isRead = act.status === 'READ';
                const isDelivered = act.status === 'DELIVERED';
                const isFailed = act.status === 'FAILED';

                return (
                  <button
                    key={act.id}
                    type="button"
                    onClick={() =>
                      void openDrilldown({
                        title: `Detail Aktivitas: ${act.campaign?.title || 'Siaran'}`,
                        subtitle: `Penerima ${act.contact?.nama_lengkap || act.phone}`,
                        kind: 'recipients',
                        filter: 'campaign',
                        value: act.campaignId,
                        searchQuery: act.phone,
                        shortcutTab: 'tracking',
                        shortcutLabel: 'Buka Tracking Live',
                      })
                    }
                    className="w-full text-left flex items-start gap-2.5 p-2.5 rounded-md border border-gray-200 bg-gray-50/70 hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors cursor-pointer"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-gray-900 truncate">
                          {act.contact?.nama_lengkap || act.phone}
                        </span>
                        <span
                          className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                            isRead
                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                              : isDelivered
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : isFailed
                              ? 'bg-red-50 text-red-700 border-red-200'
                              : 'bg-gray-100 text-gray-700 border-gray-200'
                          }`}
                        >
                          {act.status}
                        </span>
                      </div>

                      <p className="text-[11px] text-gray-500 truncate mt-0.5">
                        {act.campaign?.title || 'Siaran'} •{' '}
                        <span className="font-mono">{act.phone}</span>
                      </p>

                      <div className="text-[10px] text-gray-400 mt-1 flex items-center gap-1 tabular-nums">
                        <Clock className="w-2.5 h-2.5" />
                        <span>
                          {act.readAt
                            ? `Dibaca ${new Date(act.readAt).toLocaleTimeString('id-ID')}`
                            : act.deliveredAt
                            ? `Sampai ${new Date(act.deliveredAt).toLocaleTimeString('id-ID')}`
                            : act.sentAt
                            ? `Kirim ${new Date(act.sentAt).toLocaleTimeString('id-ID')}`
                            : 'Pending'}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Lead Responsif (Membalas Kampanye Siaran) Widget */}
      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden flex flex-col">
        <div className="px-3.5 sm:px-5 py-3 sm:py-4 border-b border-gray-200 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => toggleMobileSection('respondingLeads')}
            className="sm:pointer-events-none flex-1 min-w-0 text-left flex items-center justify-between gap-2 min-h-[40px] sm:min-h-0"
          >
            <div className="min-w-0 flex-1">
              <h3 className="font-semibold text-gray-900 text-sm flex items-center gap-1.5 flex-wrap">
                <span>Lead Responsif</span>
                <span className="hidden sm:inline text-gray-500 font-normal">(Membalas Kampanye Siaran)</span>
                <span className="px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200 text-[10px] font-mono shrink-0">
                  {stats?.respondingLeads?.length || 0} lead
                </span>
                {summary.topCampaignName && (
                  <span className="hidden md:inline-flex px-2 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] truncate max-w-[260px]">
                    Top Konversi: {summary.topCampaignName} ({summary.topCampaignResponseRate || 0}%)
                  </span>
                )}
              </h3>
              <p className="text-[11px] sm:text-xs text-gray-500 mt-0.5 line-clamp-1 sm:line-clamp-none">
                Prospek yang membalas pesan setelah menerima siaran kampanye.
              </p>
            </div>
            <span className="sm:hidden text-xs text-indigo-600 font-medium inline-flex items-center gap-0.5 shrink-0 pl-1">
              <span>{isMobileSectionOpen('respondingLeads') ? 'Tutup' : 'Detail'}</span>
              {isMobileSectionOpen('respondingLeads') ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </span>
          </button>
          <button
            type="button"
            onClick={() =>
              void openDrilldown({
                title: 'Semua Lead yang Membalas Kampanye',
                subtitle: 'Daftar lengkap lead dan isi pesan balasan dari kampanye siaran',
                kind: 'campaign_responses',
                filter: 'responded',
                shortcutTab: 'conversations',
                shortcutLabel: 'Buka Obrolan CRM',
              })
            }
            className="hidden sm:inline-flex text-xs text-indigo-600 hover:text-indigo-700 font-medium shrink-0 items-center gap-1 cursor-pointer"
          >
            <span>Lihat Semua Respon</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className={`${isMobileSectionOpen('respondingLeads') ? 'p-3.5 sm:p-5 space-y-3' : 'hidden sm:block sm:p-5'}`}>
          {summary.topCampaignName && (
            <div className="md:hidden flex items-center justify-between gap-2 text-[11px] text-gray-600 bg-gray-50 border border-gray-200 rounded-md px-2.5 py-1.5">
              <span className="truncate">
                Top Konversi: <strong className="text-gray-900">{summary.topCampaignName}</strong>
              </span>
              <span className="font-mono font-semibold text-purple-700 shrink-0">
                {summary.topCampaignResponseRate || 0}%
              </span>
            </div>
          )}

          {!stats?.respondingLeads || stats.respondingLeads.length === 0 ? (
            <EmptyState
              title="Belum ada respon siaran terdeteksi"
              description="Ketika penerima kampanye mengirim pesan balasan masuk melalui channel komunikasi (WhatsApp, Instagram, Telegram, dll), daftar respon dan cuplikan pesannya akan langsung muncul di sini."
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {stats.respondingLeads.slice(0, 6).map((lead) => (
                <div
                  key={`${lead.contactId}-${lead.campaignId}`}
                  className="rounded-lg border border-gray-200 bg-gray-50/50 p-3 sm:p-3.5 flex flex-col justify-between hover:border-indigo-300 transition-colors space-y-2.5 min-w-0"
                >
                  <div className="min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h4 className="font-semibold text-gray-900 text-xs sm:text-sm truncate max-w-full">
                            {lead.contactName || (lead.phone ? `+${lead.phone}` : 'Pelanggan')}
                          </h4>
                          {(() => {
                            const info = getChannelInfo(lead.channel);
                            return (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-medium border inline-flex items-center gap-1 shrink-0 ${info.badgeCls}`}
                              >
                                <span className={`w-1 h-1 rounded-full ${info.dotCls}`} />
                                <span>{info.shortLabel}</span>
                              </span>
                            );
                          })()}
                        </div>
                        <div className="text-[11px] font-mono text-gray-500 mt-0.5 truncate">
                          {lead.phone ? `+${lead.phone}` : 'Kontak'}
                        </div>
                      </div>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold font-mono bg-purple-50 text-purple-700 border border-purple-200 shrink-0 tabular-nums">
                        {lead.responseDelayMinutes < 1
                          ? '< 1 mnt'
                          : lead.responseDelayMinutes < 60
                          ? `${lead.responseDelayMinutes} mnt`
                          : `${Math.round(lead.responseDelayMinutes / 60)} jam`}
                      </span>
                    </div>

                    <p className="mt-2 text-xs text-gray-700 border-l-2 border-indigo-200 pl-2.5 py-0.5 line-clamp-2">
                      "{lead.responseSnippet || 'Pesan balasan diterima'}"
                    </p>
                  </div>

                  <div className="pt-2 border-t border-gray-200/80 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="text-[11px] text-gray-500 block truncate" title={lead.campaignTitle}>
                        Kampanye: <strong className="text-gray-800">{lead.campaignTitle}</strong>
                      </span>
                      <span className="text-[10px] font-mono text-gray-400">
                        {new Date(lead.respondedAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} WIB
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        onNavigate('conversations', lead.conversationId ? { conversationId: lead.conversationId } : undefined);
                      }}
                      className="min-h-[34px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-md text-xs sm:text-[11px] font-medium bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                    >
                      <span>Buka Chat</span>
                      <ArrowUpRight className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="sm:hidden pt-1">
            <button
              type="button"
              onClick={() =>
                void openDrilldown({
                  title: 'Semua Lead yang Membalas Kampanye',
                  subtitle: 'Daftar lengkap lead dan isi pesan balasan dari kampanye siaran',
                  kind: 'campaign_responses',
                  filter: 'responded',
                  shortcutTab: 'conversations',
                  shortcutLabel: 'Buka Obrolan CRM',
                })
              }
              className="w-full min-h-[40px] px-3 py-2 rounded-md border border-gray-200 bg-gray-50 hover:bg-gray-100 text-xs font-medium text-indigo-600 inline-flex items-center justify-center gap-1.5 transition-colors"
            >
              <span>Lihat Semua Respon</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {drilldown && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4"
          onClick={() => setDrilldown(null)}
        >
          <div
            className="bg-white rounded-xl border border-gray-200 shadow-xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[90dvh] sm:max-h-[88dvh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-gray-200 flex items-start justify-between gap-2 sm:gap-3 bg-gray-50/80 shrink-0">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-gray-900 truncate">{drilldown.title}</h3>
                {drilldown.subtitle && (
                  <p className="text-xs text-gray-500 mt-0.5 truncate">{drilldown.subtitle}</p>
                )}
                {(period !== 'all' || selectedSession !== 'all' || selectedChannel !== 'all') && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                    {period !== 'all' && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                        {periodLabelMap[period] || period}
                      </span>
                    )}
                    {selectedSession !== 'all' && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 font-mono">
                        Sesi: {selectedSession}
                      </span>
                    )}
                    {selectedChannel !== 'all' && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 font-mono">
                        Channel: {selectedChannel}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                {drilldown.shortcutTab && (
                  <button
                    type="button"
                    onClick={() => {
                      const tab = drilldown.shortcutTab!;
                      if (!isMenuUnlockedByLicense(tab, licenseInfo)) {
                        toast.info(getMenuLockReason(tab, licenseInfo?.plan).description);
                        onOpenPlans?.();
                        return;
                      }
                      setDrilldown(null);
                      onNavigate(tab);
                    }}
                    className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-[11px] sm:text-xs font-medium whitespace-nowrap"
                  >
                    {!isMenuUnlockedByLicense(drilldown.shortcutTab, licenseInfo) && (
                      <Lock className="w-3 h-3 text-amber-600 shrink-0" />
                    )}
                    <span>{drilldown.shortcutLabel || 'Buka Menu'}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrilldown(null)}
                  className="p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-200/70"
                  aria-label="Tutup detail"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="px-3.5 sm:px-5 py-2.5 border-b border-gray-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 shrink-0">
              <input
                type="text"
                value={drilldown.search}
                onChange={(e) => {
                  const val = e.target.value;
                  setDrilldown((prev) => (prev ? { ...prev, search: val } : null));
                }}
                placeholder="Saring cepat di daftar ini..."
                className="w-full sm:flex-1 min-w-0 sm:min-w-[200px] h-8 px-3 bg-gray-50 border border-gray-200 rounded-md text-xs focus:outline-none focus:border-indigo-500"
              />
              {!drilldown.loading && (
                <span className="text-[11px] font-mono text-gray-500 shrink-0">
                  {drilldown.totalMatched} total kecocokan
                  {drilldown.totalMatched > 200 ? ' (menampilkan 200 terbaru)' : ''}
                </span>
              )}
            </div>

            <div className="p-3.5 sm:p-5 overflow-y-auto flex-1 text-xs">
              {drilldown.loading ? (
                <LoadingState message="Memuat detail data..." />
              ) : drilldown.error ? (
                <ErrorState
                  message={drilldown.error}
                  onRetry={() =>
                    void openDrilldown({
                      title: drilldown.title,
                      subtitle: drilldown.subtitle,
                      kind: drilldown.kind,
                      filter: drilldown.filter,
                      value: drilldown.value,
                      shortcutTab: drilldown.shortcutTab,
                      shortcutLabel: drilldown.shortcutLabel,
                      searchQuery: drilldown.search,
                    })
                  }
                />
              ) : (() => {
                const q = drilldown.search.trim().toLowerCase();
                const visible = q
                  ? drilldown.items.filter((it) => JSON.stringify(it).toLowerCase().includes(q))
                  : drilldown.items;
                if (visible.length === 0) {
                  return (
                    <EmptyState
                      title="Tidak ada data yang sesuai"
                      description="Coba bersihkan kata pencarian atau periksa filter lain."
                    />
                  );
                }

                if (drilldown.kind === 'contacts') {
                  return (
                    <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                      {visible.map((c: any) => (
                        <div key={c.id} className="p-3 flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-gray-900 truncate">{c.nama_lengkap}</div>
                            <div className="text-[11px] text-gray-500 flex flex-wrap items-center gap-2 mt-0.5">
                              {c.identities && c.identities.length > 0 ? (
                                <div className="flex flex-wrap items-center gap-1">
                                  {c.identities.map((idRow: any, idIdx: number) => {
                                    const info = getChannelInfo(idRow.channel);
                                    return (
                                      <span
                                        key={idIdx}
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${info.badgeCls}`}
                                      >
                                        {info.shortLabel}: {idRow.handle || idRow.externalId}
                                      </span>
                                    );
                                  })}
                                </div>
                              ) : c.nomor_whatsapp ? (
                                <span className="font-mono text-gray-700">+{c.nomor_whatsapp}</span>
                              ) : (
                                <span className="text-gray-400 font-mono">Kontak Omnichannel</span>
                              )}
                              <span className="px-1.5 py-0.5 rounded bg-gray-100 border border-gray-200 text-[10px]">
                                {c.kategori || 'Tanpa Kategori'}
                              </span>
                              {c.tanggal_lahir && (
                                <span className="text-amber-700 font-mono text-[10px]">
                                  Lahir: {new Date(c.tanggal_lahir).toLocaleDateString('id-ID')}
                                </span>
                              )}
                            </div>
                          </div>
                          {c.tags && (
                            <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                              {c.tags}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                }

                if (drilldown.kind === 'recipients') {
                  return (
                    <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                      {visible.map((r: any) => (
                        <div key={r.id} className="p-3 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-semibold text-gray-900">
                                {r.contact?.nama_lengkap || r.phone}
                              </span>{' '}
                              <span className="font-mono text-[11px] text-gray-500">+{r.phone}</span>
                            </div>
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                                r.status === 'READ'
                                  ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                  : r.status === 'DELIVERED'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : r.status === 'FAILED'
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-gray-100 text-gray-700 border-gray-200'
                              }`}
                            >
                              {r.status}
                            </span>
                          </div>
                          {r.campaign?.title && (
                            <div className="text-[11px] text-gray-500">Kampanye: {r.campaign.title}</div>
                          )}
                          {r.errorMessage && (
                            <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1">
                              {r.errorMessage}
                            </div>
                          )}
                          <div className="text-[10px] font-mono text-gray-400">
                            {r.readAt
                              ? `Dibaca ${new Date(r.readAt).toLocaleString('id-ID')}`
                              : r.deliveredAt
                              ? `Sampai ${new Date(r.deliveredAt).toLocaleString('id-ID')}`
                              : r.sentAt
                              ? `Terkirim ${new Date(r.sentAt).toLocaleString('id-ID')}`
                              : 'Menunggu'}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                }

                if (drilldown.kind === 'campaign_responses' || drilldown.filter === 'responded') {
                  return (
                    <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                      {visible.map((r: any, idx: number) => {
                        const contactName = r.nama || r.contact?.nama_lengkap || r.name || r.nomor_whatsapp || r.phone;
                        const phone = r.nomor_whatsapp || r.phone;
                        const campaignTitle = r.campaign_title || r.campaignTitle || r.campaign?.title;
                        const snippet = r.response_message || r.messageSnippet || r.body;
                        const delayMins = r.response_delay_minutes ?? r.delayMinutes;
                        const convId = r.conversation_id || r.conversationId;

                        return (
                          <div key={r.id || `${r.contact_id || r.contactId}-${idx}`} className="p-3 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-semibold text-gray-900">{contactName}</span>
                                  {(() => {
                                    const info = getChannelInfo(r.channel);
                                    return (
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[9px] font-medium border inline-flex items-center gap-1 ${info.badgeCls}`}
                                      >
                                        <span className={`w-1 h-1 rounded-full ${info.dotCls}`} />
                                        <span>{info.shortLabel}</span>
                                      </span>
                                    );
                                  })()}
                                </div>
                                {phone && (
                                  <span className="font-mono text-[11px] text-gray-500">+{phone}</span>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                {delayMins !== undefined && delayMins !== null && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200 font-mono">
                                    Respon dalam {delayMins < 60 ? `${delayMins} mnt` : `${Math.round(delayMins / 60)} jam`}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDrilldown(null);
                                    onNavigate('conversations', convId ? { conversationId: convId } : undefined);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-medium cursor-pointer"
                                >
                                  <span>Buka Chat</span>
                                  <ArrowUpRight className="w-3 h-3" />
                                </button>
                              </div>
                            </div>

                            {snippet && (
                              <div className="text-[11px] text-gray-700 bg-gray-50 border border-gray-200 rounded p-2 italic">
                                "{snippet}"
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-gray-500">
                              {campaignTitle && (
                                <span>Kampanye: <strong className="text-gray-700">{campaignTitle}</strong></span>
                              )}
                              <div className="flex items-center gap-2 font-mono">
                                {r.sent_at || r.sentAt ? (
                                  <span>Kirim: {new Date(r.sent_at || r.sentAt).toLocaleString('id-ID')}</span>
                                ) : null}
                                {r.responded_at || r.respondedAt ? (
                                  <span className="text-purple-700 font-semibold">
                                    • Balas: {new Date(r.responded_at || r.respondedAt).toLocaleString('id-ID')}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                }

                if (drilldown.kind === 'csat') {
                  return (
                    <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                      {visible.map((item: any) => (
                        <div key={item.id} className="p-3 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-semibold text-gray-900">{item.contactName}</span>
                              {item.phone && (
                                <span className="ml-2 font-mono text-[11px] text-gray-500">+{item.phone}</span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-mono font-bold">
                                <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                                {Number(item.overallScore ?? item.rating).toFixed(1)}/5
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setDrilldown(null);
                                  onNavigate('conversations', {
                                    conversationId: item.conversationId,
                                    csatToken: item.token || null,
                                  });
                                }}
                                className="px-2 py-0.5 rounded border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-medium"
                              >
                                Buka Chat
                              </button>
                            </div>
                          </div>
                          {item.feedback && (
                            <p className="text-gray-600 italic">"{item.feedback}"</p>
                          )}
                          <div className="text-[10px] text-gray-500 flex flex-wrap gap-3">
                            {item.agentName && <span>Agent: {item.agentName}</span>}
                            {item.profileName && <span>Survei: {item.profileName}</span>}
                            {item.submittedAt && (
                              <span className="font-mono">
                                {new Date(item.submittedAt).toLocaleString('id-ID')}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                }

                // conversations
                return (
                  <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                    {visible.map((c: any) => (
                      <div key={c.id} className="p-3 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="font-semibold text-gray-900 truncate">{c.displayName}</span>
                            {c.isGroup && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                                Grup Chat
                              </span>
                            )}
                            {c.excludeFromMetrics && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-700 border border-gray-200">
                                {c.excludeReason || 'Non-Penilaian'}
                              </span>
                            )}
                            {(() => {
                              const info = getChannelInfo(c.channel);
                              return (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium border inline-flex items-center gap-1 ${info.badgeCls}`}
                                >
                                  <span className={`w-1.5 h-1.5 rounded-full ${info.dotCls}`} />
                                  <span>{info.shortLabel}</span>
                                  {c.wahaSession && (
                                    <span className="opacity-75 font-mono">({c.wahaSession})</span>
                                  )}
                                </span>
                              );
                            })()}
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                              {c.status}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setDrilldown(null);
                              onNavigate('conversations', { conversationId: c.id });
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-medium shrink-0"
                          >
                            Buka Chat <ArrowUpRight className="w-3 h-3" />
                          </button>
                        </div>
                        {c.lastMessage && (
                          <p className="text-gray-600 line-clamp-1">{c.lastMessage}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-3 text-[10px] font-mono text-gray-500">
                          {c.assignedAgentName && <span>Agent: {c.assignedAgentName}</span>}
                          {c.frtSeconds !== null && c.frtSeconds !== undefined && (
                            <span className={c.slaMet ? 'text-emerald-700' : 'text-rose-700'}>
                              FRT: {formatDurationShort(c.frtSeconds)} ({c.slaMet ? 'SLA OK' : 'Lewat SLA'})
                            </span>
                          )}
                          {c.resolutionSeconds !== null && c.resolutionSeconds !== undefined && (
                            <span>Selesai dlm: {formatDurationShort(c.resolutionSeconds)}</span>
                          )}
                          {c.lastMessageAt && (
                            <span>{new Date(c.lastMessageAt).toLocaleString('id-ID')}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {showCsatDetailsModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4"
          onClick={() => setShowCsatDetailsModal(false)}
        >
          <div
            className="bg-white rounded-xl border border-gray-200 shadow-lg w-full max-w-2xl overflow-hidden flex flex-col max-h-[90dvh] sm:max-h-[85vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3.5 sm:px-5 py-3 sm:py-4 border-b border-gray-200 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-gray-900 truncate">
                  Rincian Skor CSAT Per Kriteria &amp; Target
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  Skor rata-rata total:{' '}
                  <strong className="font-mono text-gray-900">
                    {convAnalytics.csatAverage !== null ? convAnalytics.csatAverage.toFixed(2) : '-'} / 5.0
                  </strong>{' '}
                  dari {convAnalytics.csatCount} penilaian. Klik kriteria untuk melihat sebaran bintang.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCsatDetailsModal(false)}
                className="p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 shrink-0"
                aria-label="Tutup detail CSAT"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3.5 sm:p-5 overflow-y-auto space-y-4 sm:space-y-5 text-xs">
              {/* Breakdown per Kriteria */}
              <div className="space-y-2.5">
                <h4 className="font-semibold text-gray-900 text-xs uppercase tracking-wider text-[11px]">
                  Skor Rata-rata per Parameter / Aspek
                </h4>
                {!convAnalytics.csatByCriterion || convAnalytics.csatByCriterion.length === 0 ? (
                  <p className="text-xs text-gray-400 py-3">
                    Belum ada data penilaian per kriteria (masih menggunakan rating tunggal atau belum ada ulasan masuk).
                  </p>
                ) : (
                  <div className="space-y-2">
                    {convAnalytics.csatByCriterion.map((crit) => {
                      const pct = Math.min(100, Math.round((crit.average / 5) * 100));
                      const isExpanded = expandedCriterionKey === crit.key;
                      return (
                        <div
                          key={crit.key}
                          onClick={() => setExpandedCriterionKey(isExpanded ? null : crit.key)}
                          className="p-3 rounded-lg border border-gray-200 bg-gray-50/70 hover:bg-amber-50/40 cursor-pointer space-y-2 transition-colors"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-gray-900 inline-flex items-center gap-1">
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5 text-gray-500" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-gray-500" />
                              )}
                              <span>{crit.label}</span>
                              <span className="font-mono text-[10px] text-gray-400 font-normal">
                                ({crit.key})
                              </span>
                            </span>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setShowCsatDetailsModal(false);
                                  void openDrilldown({
                                    title: `Respon CSAT Aspek: ${crit.label}`,
                                    subtitle: `Rata-rata ${crit.average.toFixed(2)}/5 dari ${crit.count} penilaian`,
                                    kind: 'csat',
                                    filter: 'criterion',
                                    value: crit.key,
                                  });
                                }}
                                className="text-[11px] font-medium text-indigo-600 hover:underline"
                              >
                                {crit.count} penilai →
                              </button>
                              <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-mono font-bold">
                                {crit.average.toFixed(2)} / 5
                              </span>
                            </div>
                          </div>
                          <div className="w-full h-2 bg-gray-200 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-amber-400 rounded-full transition-all"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          {isExpanded && crit.distribution && (
                            <div className="pt-2 border-t border-gray-200 grid grid-cols-3 sm:grid-cols-5 gap-1.5 text-[10px]">
                              {[5, 4, 3, 2, 1].map((s) => (
                                <div
                                  key={s}
                                  className="px-2 py-1 rounded bg-white border border-gray-200 flex items-center justify-between"
                                >
                                  <span className="font-mono text-gray-600 inline-flex items-center gap-0.5">
                                    {s}
                                    <Star className="w-3 h-3 text-amber-400 fill-amber-400 shrink-0" aria-hidden="true" />
                                  </span>
                                  <span className="font-mono font-semibold text-gray-900">
                                    {crit.distribution?.[s] || 0}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Breakdown per Target Profile */}
              {convAnalytics.csatByProfile && convAnalytics.csatByProfile.length > 0 && (
                <div className="space-y-2.5 pt-2 border-t border-gray-200">
                  <h4 className="font-semibold text-gray-900 text-[11px] uppercase tracking-wider">
                    Skor per Target Survei
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {convAnalytics.csatByProfile.map((prof) => {
                      const openProfileDrilldown = () => {
                        setShowCsatDetailsModal(false);
                        void openDrilldown({
                          title: `Respon CSAT Target: ${prof.profileName}`,
                          subtitle: `Skor ${prof.average.toFixed(2)}/5 (${prof.count} penilaian)`,
                          kind: 'csat',
                          filter: 'profile',
                          value: prof.profileId,
                        });
                      };
                      return (
                        <div
                          key={prof.profileId}
                          role="button"
                          tabIndex={0}
                          onClick={openProfileDrilldown}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              openProfileDrilldown();
                            }
                          }}
                          className="p-3 rounded-lg border border-gray-200 bg-white hover:border-indigo-300 hover:bg-indigo-50/20 cursor-pointer space-y-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                        >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-gray-900 truncate">{prof.profileName}</span>
                          <span className="font-mono font-bold text-indigo-700 shrink-0">
                            {prof.average.toFixed(2)}/5 ({prof.count})
                          </span>
                        </div>
                        {prof.criteria.length > 0 && (
                          <div className="space-y-1 pt-1 border-t border-gray-100 text-[11px]">
                            {prof.criteria.map((c) => (
                              <div key={c.key} className="flex items-center justify-between text-gray-600">
                                <span className="truncate">{c.label}</span>
                                <span className="font-mono font-semibold text-gray-900">
                                  {c.average.toFixed(2)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Dashboard;
