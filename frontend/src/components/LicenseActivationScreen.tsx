import React, { useState, useEffect } from 'react';
import { Building2, ClipboardPaste, KeyRound, RefreshCw, X } from 'lucide-react';
import api from '../services/api';
import { AuthStatus, LicenseInfo, TenantWorkspaceItem } from '../types';
import { Button } from './ui/Button';
import { useToast } from './ui/ToastProvider';

interface LicenseActivationScreenProps {
  licenseInfo: LicenseInfo;
  user: AuthStatus['user'] | null;
  onLicenseUpdated: () => void;
  onOpenPlans: () => void;
  onWorkspaceSwitched?: (user: NonNullable<AuthStatus['user']>, license?: LicenseInfo) => void;
  onLogout?: () => void;
  onBackToLanding?: () => void;
}

export const LicenseActivationScreen: React.FC<LicenseActivationScreenProps> = ({
  licenseInfo,
  user,
  onLicenseUpdated,
  onOpenPlans,
  onWorkspaceSwitched,
  onLogout,
  onBackToLanding,
}) => {
  const toast = useToast();
  const [licenseKey, setLicenseKey] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [workspaces, setWorkspaces] = useState<TenantWorkspaceItem[]>([]);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getMyWorkspaces()
      .then((res) => {
        if (active) setWorkspaces(res.workspaces || []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [licenseInfo.companyId]);

  const handleSwitchWorkspace = async (companyId: string) => {
    if (!companyId || switchingId || companyId === (user?.companyId || licenseInfo.companyId)) return;
    setSwitchingId(companyId);
    try {
      const res = await api.switchWorkspace(companyId);
      toast.success(`Beralih ke workspace "${res.company?.name || res.user.companyName}"`);
      if (onWorkspaceSwitched) {
        onWorkspaceSwitched(res.user, res.license);
      } else {
        onLicenseUpdated();
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Gagal beralih workspace.');
    } finally {
      setSwitchingId(null);
    }
  };

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = licenseKey.trim().toUpperCase();
    if (!cleaned || activating) return;
    setKeyError(null);
    setActivating(true);
    try {
      await api.activateLicense(cleaned);
      toast.success('Lisensi berhasil diaktivasi. Selamat datang di Reneo CRM!');
      onLicenseUpdated();
    } catch (err: any) {
      const msg = err.response?.data?.error || 'Kunci lisensi tidak valid atau gagal diaktivasi. Periksa kembali kode Anda.';
      setKeyError(msg);
      toast.error(msg);
    } finally {
      setActivating(false);
    }
  };

  const handlePasteKey = async () => {
    try {
      if (!navigator.clipboard?.readText) {
        toast.info('Browser tidak mengizinkan tempel otomatis. Tempel manual ke kolom kunci.');
        return;
      }
      const text = (await navigator.clipboard.readText()).trim().toUpperCase();
      if (!text) {
        toast.info('Clipboard kosong.');
        return;
      }
      setLicenseKey(text);
      setKeyError(null);
    } catch {
      toast.info('Izin clipboard ditolak. Tempel kunci secara manual ke kolom input.');
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const updated = await api.syncLicense();
      if (!updated.isExpired && (updated.status === 'ACTIVE' || updated.status === 'TRIAL')) {
        toast.success(
          updated.status === 'TRIAL'
            ? 'Lisensi masa coba (Trial) aktif ditemukan dan berhasil disinkronkan.'
            : 'Lisensi aktif ditemukan dan berhasil disinkronkan.'
        );
        onLicenseUpdated();
      } else {
        toast.info('Belum ada lisensi aktif di akun Reneo Anda. Silakan pilih paket terlebih dahulu.');
      }
    } catch {
      toast.error('Gagal menyinkronkan lisensi dengan Reneo.');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="min-h-screen supports-[height:100dvh]:min-h-dvh bg-gray-50 flex items-center justify-center p-3 sm:p-4">
      <div className="w-full max-w-2xl bg-white rounded-lg border border-gray-200 overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-gray-200 p-4 sm:p-6">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase border ${
                  licenseInfo.status === 'SUSPENDED' || licenseInfo.status === 'EXPIRED'
                    ? 'bg-red-50 text-red-700 border-red-200'
                    : 'bg-gray-100 text-gray-700 border-gray-200'
                }`}
              >
                {licenseInfo.status === 'EXPIRED'
                  ? 'Kedaluwarsa'
                  : licenseInfo.status === 'SUSPENDED'
                  ? 'Disuspend'
                  : 'Belum Aktif'}
              </span>
              {licenseInfo.plan && licenseInfo.status !== 'UNLICENSED' && (
                <span className="text-[11px] text-gray-600 font-medium">
                  Paket terakhir: <strong>{licenseInfo.plan}</strong>
                </span>
              )}
            </div>
            <h1 className="text-base font-semibold text-gray-900">
              Aktivasi &amp; Perpanjangan Lisensi Reneo CRM
            </h1>
            <p className="text-xs text-gray-500 leading-relaxed">
              {licenseInfo.status === 'EXPIRED'
                ? 'Masa aktif lisensi CRM Anda telah berakhir. Lihat info lisensi untuk memperpanjang atau pasang kunci lisensi baru.'
                : 'Akun CRM Anda sudah siap. Pilih paket lisensi atau masukkan kunci lisensi yang sudah Anda terima.'}
            </p>
            {user && (
              <div className="space-y-2 pt-1">
                <p className="text-[11px] text-gray-500 break-words">
                  Akun terdaftar: <span className="font-medium text-gray-800">{user.name}</span> ({user.email}) · Workspace:{' '}
                  <strong className="text-gray-900">
                    {user.companyName || licenseInfo.companyName || 'Workspace Utama'}
                  </strong>
                </p>
                {workspaces.length > 1 && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <label
                      htmlFor="license-workspace-select"
                      className="text-[11px] text-gray-600 inline-flex items-center gap-1 font-medium"
                    >
                      <Building2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      Pindah Workspace:
                    </label>
                    <select
                      id="license-workspace-select"
                      value={user.companyId || licenseInfo.companyId || ''}
                      disabled={Boolean(switchingId)}
                      onChange={(e) => void handleSwitchWorkspace(e.target.value)}
                      className="h-9 sm:h-8 px-2.5 rounded-md border border-gray-300 bg-white text-xs font-medium text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 max-w-full"
                    >
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name} ({ws.license.status === 'UNLICENSED' ? 'Belum Aktif' : ws.license.plan})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}
          </div>

          {(onBackToLanding || onLogout) && (
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {onBackToLanding && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onBackToLanding}
                >
                  Halaman Utama
                </Button>
              )}
              {onLogout && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={onLogout}
                >
                  Keluar
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-gray-200">
          {/* Step 1: Pilih Lisensi & Bayar */}
          <div className="p-4 sm:p-6 bg-gray-50/40 flex flex-col justify-between gap-4">
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-gray-900">
                {licenseInfo.status === 'EXPIRED' ? '1. Info Lisensi & Perpanjang' : '1. Beli / Pilih Paket Lisensi'}
              </div>
              <p className="text-xs text-gray-500 leading-relaxed">
                {licenseInfo.status === 'EXPIRED'
                  ? 'Periksa detail masa aktif terakhir dan perpanjang langsung untuk 1 bulan, 3 bulan, 6 bulan, atau lebih.'
                  : 'Lihat daftar paket lisensi resmi dari panel Reneo, pilih durasi langganan, dan dapatkan kunci aktivasi otomatis.'}
              </p>
            </div>
            <Button
              type="button"
              variant="primary"
              className="w-full min-h-[40px] sm:min-h-[36px]"
              onClick={onOpenPlans}
            >
              {licenseInfo.status === 'EXPIRED' ? 'Lihat Info & Perpanjang' : 'Pilih Paket & Durasi'}
            </Button>
          </div>

          {/* Step 2: Pasang / Aktivasi Kunci Lisensi */}
          <form onSubmit={handleActivate} className="p-4 sm:p-6 flex flex-col justify-between gap-4">
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-gray-900">
                2. Pasang Kunci Lisensi
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="license-activation-key-input"
                  className="text-[11px] font-medium text-gray-700 inline-flex items-center gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                  <span>Kunci Lisensi CRM</span>
                </label>

                <div className="relative flex items-center">
                  <input
                    id="license-activation-key-input"
                    type="text"
                    required
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="RN-CRM-XXXX-XXXX"
                    value={licenseKey}
                    onChange={(e) => {
                      setLicenseKey(e.target.value.toUpperCase());
                      if (keyError) setKeyError(null);
                    }}
                    aria-invalid={Boolean(keyError)}
                    aria-describedby={keyError ? 'license-activation-key-error' : 'license-activation-key-hint'}
                    className={`w-full h-10 sm:h-9 pl-3 pr-20 bg-white border rounded-md text-xs sm:text-[13px] font-mono tracking-wider uppercase text-gray-900 placeholder:text-gray-400 placeholder:normal-case placeholder:tracking-normal focus:outline-none focus:ring-2 transition-colors ${
                      keyError
                        ? 'border-red-300 focus:border-red-500 focus:ring-red-500/20'
                        : 'border-gray-300 focus:border-indigo-500 focus:ring-indigo-500/20'
                    }`}
                  />
                  <div className="absolute right-1.5 flex items-center gap-1">
                    {licenseKey ? (
                      <button
                        type="button"
                        onClick={() => {
                          setLicenseKey('');
                          setKeyError(null);
                        }}
                        className="h-7 px-2 rounded text-[11px] font-medium text-gray-500 hover:text-gray-800 hover:bg-gray-100 inline-flex items-center gap-1 transition-colors"
                        title="Hapus input"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span className="sr-only">Hapus</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handlePasteKey()}
                        className="h-7 px-2 rounded border border-gray-200 bg-gray-50 hover:bg-gray-100 text-[11px] font-medium text-gray-700 inline-flex items-center gap-1 transition-colors"
                        title="Tempel kunci dari clipboard"
                      >
                        <ClipboardPaste className="w-3 h-3 text-gray-500" />
                        <span>Tempel</span>
                      </button>
                    )}
                  </div>
                </div>

                {keyError ? (
                  <p id="license-activation-key-error" role="alert" className="text-[11px] text-red-600 leading-snug">
                    {keyError}
                  </p>
                ) : (
                  <p id="license-activation-key-hint" className="text-[11px] text-gray-500 leading-snug">
                    Masukkan kode aktivasi dari email atau invoice pembelian lisensi Anda.
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <Button
                type="submit"
                variant="secondary"
                className="flex-1 min-h-[40px] sm:min-h-[36px]"
                isLoading={activating}
                disabled={!licenseKey.trim()}
              >
                Aktivasi Lisensi
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={handleSync}
                isLoading={syncing}
                className="min-h-[40px] sm:min-h-[36px] shrink-0"
                title="Sinkronkan status lisensi dari Reneo"
              >
                {!syncing && <RefreshCw className="w-3.5 h-3.5 mr-1.5" />}
                Sinkronkan
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

