import React, { useEffect, useState } from 'react';
import { PhoneCall, Plus, RefreshCw, Save, Trash2, Video } from 'lucide-react';
import api from '../../services/api';
import type { CallConfig, CallIceServer } from '../../types';
import { useToast } from '../../components/ui/ToastProvider';

interface CallSettingsPanelProps {
  canEdit: boolean;
}

export const CallSettingsPanel: React.FC<CallSettingsPanelProps> = ({ canEdit }) => {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingIce, setTestingIce] = useState(false);
  const [iceTestResult, setIceTestResult] = useState<{
    host: number;
    srflx: number;
    relay: number;
    summary: string;
  } | null>(null);
  const [form, setForm] = useState<CallConfig | null>(null);

  useEffect(() => {
    api
      .getCallConfig()
      .then((cfg) => setForm(cfg))
      .catch((err: any) => {
        toast.error(err?.response?.data?.error || 'Gagal memuat pengaturan panggilan.');
      })
      .finally(() => setLoading(false));
  }, [toast]);

  const handleSave = async () => {
    if (!form || !canEdit) return;
    setSaving(true);
    try {
      const updated = await api.updateCallConfig(form);
      setForm(updated);
      toast.success('Pengaturan panggilan suara & video berhasil disimpan.');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Gagal menyimpan pengaturan panggilan.');
    } finally {
      setSaving(false);
    }
  };

  const addIceServer = () => {
    if (!form) return;
    setForm({
      ...form,
      iceServers: [...form.iceServers, { urls: '', username: '', credential: '' }],
    });
  };

  const updateIceServer = (index: number, patch: Partial<CallIceServer>) => {
    if (!form) return;
    const next = form.iceServers.map((item, idx) =>
      idx === index ? { ...item, ...patch } : item
    );
    setForm({ ...form, iceServers: next });
  };

  const removeIceServer = (index: number) => {
    if (!form) return;
    setForm({
      ...form,
      iceServers: form.iceServers.filter((_, idx) => idx !== index),
    });
  };

  const handleTestIceServers = async () => {
    if (!form || testingIce) return;
    if (typeof RTCPeerConnection === 'undefined') {
      toast.error('Browser tidak mendukung WebRTC RTCPeerConnection.');
      return;
    }
    const validServers = form.iceServers
      .map((s) => {
        const urls = Array.isArray(s.urls)
          ? s.urls.map((u) => u.trim()).filter(Boolean)
          : String(s.urls || '').trim();
        if (!urls || (Array.isArray(urls) && urls.length === 0)) return null;
        const entry: RTCIceServer = { urls };
        if (s.username?.trim()) entry.username = s.username.trim();
        if (s.credential?.trim()) entry.credential = s.credential.trim();
        return entry;
      })
      .filter(Boolean) as RTCIceServer[];

    setTestingIce(true);
    setIceTestResult(null);
    let pc: RTCPeerConnection | null = null;
    try {
      pc = new RTCPeerConnection({ iceServers: validServers });
      pc.createDataChannel('ice-test');

      const counts = { host: 0, srflx: 0, relay: 0 };
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 4500);
        pc!.onicecandidate = (ev) => {
          if (!ev.candidate) {
            done();
            return;
          }
          const cand = ev.candidate.candidate || '';
          if (cand.includes(' typ relay')) counts.relay += 1;
          else if (cand.includes(' typ srflx')) counts.srflx += 1;
          else if (cand.includes(' typ host')) counts.host += 1;
        };
        void pc!
          .createOffer()
          .then((offer) => pc!.setLocalDescription(offer))
          .catch(() => done());
      });

      const summary =
        counts.relay > 0
          ? 'STUN & TURN Relay aktif. Siap dipakai di jaringan seluler (4G/5G) maupun WiFi ketat.'
          : counts.srflx > 0
          ? 'STUN terhubung, namun tidak ada kandidat TURN Relay. Jika panggilan seluler (4G/5G) sering gagal nyambung, tambahkan server TURN.'
          : 'Tidak ada kandidat STUN/TURN yang berhasil dikumpulkan. Periksa alamat server atau firewall.';
      setIceTestResult({ ...counts, summary });
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menguji server STUN/TURN.');
    } finally {
      try {
        pc?.close();
      } catch {
        // Ignore close error
      }
      setTestingIce(false);
    }
  };

  if (loading || !form) {
    return (
      <div className="bg-white border border-gray-200 rounded-xl p-5 text-xs text-gray-500">
        Memuat pengaturan panggilan suara &amp; video...
      </div>
    );
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="px-5 py-4 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">
            Panggilan Suara &amp; Video CRM
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Kelola panggilan native WhatsApp Official, pengalihan panggilan WAHA, dan ruang video call per channel.
          </p>
        </div>

        {canEdit && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-9 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Menyimpan...' : 'Simpan Pengaturan'}</span>
          </button>
        )}
      </div>

      <div className="p-5 space-y-5 text-xs">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="flex items-start gap-2.5 p-3 rounded-lg border border-gray-200 cursor-pointer">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
            />
            <div>
              <span className="font-semibold text-gray-900 block">Aktifkan Panggilan CRM</span>
              <span className="text-[11px] text-gray-500">
                Menampilkan tombol telepon di inbox CS dan menerima panggilan masuk.
              </span>
            </div>
          </label>

          <label className="flex items-start gap-2.5 p-3 rounded-lg border border-gray-200 cursor-pointer">
            <input
              type="checkbox"
              disabled={!canEdit || !form.enabled}
              checked={form.allowVideoCall}
              onChange={(e) => setForm({ ...form, allowVideoCall: e.target.checked })}
              className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
            />
            <div>
              <span className="font-semibold text-gray-900 inline-flex items-center gap-1">
                <Video className="w-3.5 h-3.5 text-indigo-600" />
                Aktifkan Video Call
              </span>
              <span className="text-[11px] text-gray-500 block">
                Mengizinkan video call &amp; berbagi layar melalui ruang panggilan web untuk semua channel.
              </span>
            </div>
          </label>

          <label className="flex items-start gap-2.5 p-3 rounded-lg border border-gray-200 cursor-pointer">
            <input
              type="checkbox"
              disabled={!canEdit || !form.enabled}
              checked={form.wahaAutoRejectInbound}
              onChange={(e) => setForm({ ...form, wahaAutoRejectInbound: e.target.checked })}
              className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
            />
            <div>
              <span className="font-semibold text-gray-900 block">Auto-Alihkan Panggilan WAHA</span>
              <span className="text-[11px] text-gray-500">
                Tolak panggilan masuk WhatsApp WAHA dan balas otomatis dengan tautan ruang panggilan CRM.
              </span>
            </div>
          </label>

          <label className="flex items-start gap-2.5 p-3 rounded-lg border border-gray-200 cursor-pointer">
            <input
              type="checkbox"
              disabled={!canEdit || !form.enabled}
              checked={form.autoSendCsatOnCallEnd !== false}
              onChange={(e) => setForm({ ...form, autoSendCsatOnCallEnd: e.target.checked })}
              className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
            />
            <div>
              <span className="font-semibold text-gray-900 block">
                Auto-Kirim Tautan Penilaian Panggilan WhatsApp Native
              </span>
              <span className="text-[11px] text-gray-500">
                Panggilan suara &amp; video web langsung menampilkan penilaian di halaman web panggilan. Opsi ini hanya mengirim tautan penilaian panggilan ke chat setelah panggilan WhatsApp Native berakhir.
              </span>
            </div>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Nama Usaha / Brand Panggilan (Opsional)
            </label>
            <input
              type="text"
              disabled={!canEdit}
              value={form.brandName || ''}
              onChange={(e) => setForm({ ...form, brandName: e.target.value })}
              placeholder="Otomatis dari Profil Usaha CRM"
              className="w-full h-9 px-3 rounded-lg border border-gray-300 text-xs focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
            <p className="text-[11px] text-gray-500 mt-1">
              Kosongkan untuk mengikuti Nama Usaha CRM atau profil CSAT sesi terkait.
            </p>
          </div>

          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Base URL Publik Ruang Panggilan (Opsional)
            </label>
            <input
              type="url"
              disabled={!canEdit}
              value={form.publicBaseUrl}
              onChange={(e) => setForm({ ...form, publicBaseUrl: e.target.value })}
              placeholder="https://crm.domainanda.com"
              className="w-full h-9 px-3 rounded-lg border border-gray-300 text-xs font-mono focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
            <p className="text-[11px] text-gray-500 mt-1">
              Kosongkan untuk mengikuti domain CRM saat ini secara otomatis.
            </p>
          </div>

          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Masa Berlaku Tautan Panggilan (Menit)
            </label>
            <input
              type="number"
              min={5}
              max={180}
              disabled={!canEdit}
              value={form.guestLinkExpiryMinutes}
              onChange={(e) =>
                setForm({
                  ...form,
                  guestLinkExpiryMinutes: Number.parseInt(e.target.value || '20', 10) || 20,
                })
              }
              className="w-full h-9 px-3 rounded-lg border border-gray-300 text-xs font-mono focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
          </div>

          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Batas Dering WhatsApp Official (Detik)
            </label>
            <input
              type="number"
              min={10}
              max={30}
              disabled={!canEdit}
              value={form.metaRingTimeoutSeconds}
              onChange={(e) =>
                setForm({
                  ...form,
                  metaRingTimeoutSeconds: Number.parseInt(e.target.value || '18', 10) || 18,
                })
              }
              className="w-full h-9 px-3 rounded-lg border border-gray-300 text-xs font-mono focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Template Undangan Panggilan Keluar
            </label>
            <textarea
              rows={3}
              disabled={!canEdit}
              value={form.outboundInviteTemplate}
              onChange={(e) => setForm({ ...form, outboundInviteTemplate: e.target.value })}
              className="w-full p-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
            <p className="text-[10px] text-gray-500 mt-1 font-mono">
              Variabel: {'{nama}'}, {'{tipe_panggilan}'}, {'{link_panggilan}'}
            </p>
          </div>

          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Template Balasan Panggilan Masuk WAHA
            </label>
            <textarea
              rows={3}
              disabled={!canEdit}
              value={form.wahaInboundReplyTemplate}
              onChange={(e) => setForm({ ...form, wahaInboundReplyTemplate: e.target.value })}
              className="w-full p-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
            <p className="text-[10px] text-gray-500 mt-1 font-mono">
              Variabel: {'{nama}'}, {'{tipe_panggilan}'}, {'{link_panggilan}'}
            </p>
          </div>

          <div>
            <label className="block font-medium text-gray-700 mb-1">
              Template Permintaan Izin WhatsApp Official
            </label>
            <textarea
              rows={3}
              disabled={!canEdit}
              value={form.metaPermissionTemplate}
              onChange={(e) => setForm({ ...form, metaPermissionTemplate: e.target.value })}
              className="w-full p-2.5 rounded-lg border border-gray-300 text-xs focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
            />
            <p className="text-[10px] text-gray-500 mt-1 font-mono">
              Variabel: {'{nama}'}
            </p>
          </div>
        </div>

        <div className="border-t border-gray-200 pt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-semibold text-gray-900">
                Survei Penilaian Panggilan (Terpisah dari CSAT Chat)
              </h4>
              <p className="text-[11px] text-gray-500">
                Kriteria dan pesan yang tampil di halaman web penilaian setelah panggilan suara atau video call berakhir.
              </p>
            </div>
            {canEdit && form.feedbackSurvey && (
              <button
                type="button"
                onClick={() => {
                  const survey = form.feedbackSurvey!;
                  const nextKey = `aspek_${Date.now().toString(36)}`;
                  setForm({
                    ...form,
                    feedbackSurvey: {
                      ...survey,
                      criteria: [
                        ...survey.criteria,
                        {
                          key: nextKey,
                          label: 'Aspek Baru',
                          description: '',
                          required: false,
                          isActive: true,
                        },
                      ],
                    },
                  });
                }}
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-xs font-medium cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Tambah Kriteria
              </button>
            )}
          </div>

          {form.feedbackSurvey && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-gray-700 mb-1">
                    Kalimat Pembuka Penilaian
                  </label>
                  <input
                    type="text"
                    disabled={!canEdit}
                    value={form.feedbackSurvey.greetingText}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        feedbackSurvey: {
                          ...form.feedbackSurvey!,
                          greetingText: e.target.value,
                        },
                      })
                    }
                    className="w-full h-9 px-3 rounded-lg border border-gray-300 text-xs focus:outline-none focus:border-indigo-500 disabled:bg-gray-50"
                  />
                </div>
                <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-gray-200 bg-slate-50 cursor-pointer self-end">
                  <input
                    type="checkbox"
                    disabled={!canEdit}
                    checked={form.feedbackSurvey.requireFeedbackOnLow}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        feedbackSurvey: {
                          ...form.feedbackSurvey!,
                          requireFeedbackOnLow: e.target.checked,
                        },
                      })
                    }
                    className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <div>
                    <span className="font-medium text-gray-900 block">
                      Wajibkan Komentar Jika Skor Rendah (1 - 2)
                    </span>
                    <span className="text-[11px] text-gray-500">
                      Meminta pelanggan menuliskan alasan jika rata-rata nilai panggilan 2 atau kurang.
                    </span>
                  </div>
                </label>
              </div>

              <div className="space-y-2">
                {form.feedbackSurvey.criteria.map((crit, idx) => (
                  <div
                    key={crit.key}
                    className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center p-2.5 rounded-lg bg-slate-50 border border-gray-200"
                  >
                    <input
                      type="text"
                      disabled={!canEdit}
                      value={crit.label}
                      onChange={(e) => {
                        const next = form.feedbackSurvey!.criteria.map((c, i) =>
                          i === idx ? { ...c, label: e.target.value } : c
                        );
                        setForm({
                          ...form,
                          feedbackSurvey: { ...form.feedbackSurvey!, criteria: next },
                        });
                      }}
                      placeholder="Nama kriteria (mis. Kualitas Suara / Video)"
                      className="md:col-span-4 h-8 px-2.5 rounded border border-gray-300 bg-white text-xs focus:outline-none focus:border-indigo-500"
                    />
                    <input
                      type="text"
                      disabled={!canEdit}
                      value={crit.description || ''}
                      onChange={(e) => {
                        const next = form.feedbackSurvey!.criteria.map((c, i) =>
                          i === idx ? { ...c, description: e.target.value } : c
                        );
                        setForm({
                          ...form,
                          feedbackSurvey: { ...form.feedbackSurvey!, criteria: next },
                        });
                      }}
                      placeholder="Deskripsi singkat (opsional)"
                      className="md:col-span-4 h-8 px-2.5 rounded border border-gray-300 bg-white text-xs focus:outline-none focus:border-indigo-500"
                    />
                    <label className="md:col-span-2 inline-flex items-center gap-1.5 text-[11px] text-gray-700 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={crit.required}
                        onChange={(e) => {
                          const next = form.feedbackSurvey!.criteria.map((c, i) =>
                            i === idx ? { ...c, required: e.target.checked } : c
                          );
                          setForm({
                            ...form,
                            feedbackSurvey: { ...form.feedbackSurvey!, criteria: next },
                          });
                        }}
                        className="rounded border-gray-300 text-indigo-600"
                      />
                      Wajib
                    </label>
                    <div className="md:col-span-2 flex items-center justify-end gap-2">
                      <label className="inline-flex items-center gap-1 text-[11px] text-gray-700 cursor-pointer">
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={crit.isActive}
                          onChange={(e) => {
                            const next = form.feedbackSurvey!.criteria.map((c, i) =>
                              i === idx ? { ...c, isActive: e.target.checked } : c
                            );
                            setForm({
                              ...form,
                              feedbackSurvey: { ...form.feedbackSurvey!, criteria: next },
                            });
                          }}
                          className="rounded border-gray-300 text-indigo-600"
                        />
                        Aktif
                      </label>
                      {canEdit && form.feedbackSurvey!.criteria.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            const next = form.feedbackSurvey!.criteria.filter((_, i) => i !== idx);
                            setForm({
                              ...form,
                              feedbackSurvey: { ...form.feedbackSurvey!, criteria: next },
                            });
                          }}
                          title="Hapus kriteria"
                          className="h-8 w-8 rounded border border-gray-200 bg-white hover:bg-rose-50 hover:text-rose-600 text-gray-500 inline-flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="border-t border-gray-200 pt-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-semibold text-gray-900">Server STUN / TURN (Koneksi Audio &amp; Video)</h4>
              <p className="text-[11px] text-gray-500">
                Tambahkan server TURN jika pelanggan sering terhubung melalui jaringan seluler (4G/5G) atau firewall kantor ketat.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={testingIce}
                onClick={() => void handleTestIceServers()}
                className="h-8 px-2.5 rounded-md border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 text-xs font-medium inline-flex items-center gap-1 disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testingIce ? 'animate-spin' : ''}`} />
                <span>{testingIce ? 'Menguji...' : 'Uji STUN / TURN'}</span>
              </button>
              {canEdit && (
                <button
                  type="button"
                  onClick={addIceServer}
                  className="h-8 px-2.5 rounded-md border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 text-xs font-medium inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Tambah Server</span>
                </button>
              )}
            </div>
          </div>

          {iceTestResult && (
            <div
              className={`p-2.5 rounded-lg border text-[11px] leading-relaxed ${
                iceTestResult.relay > 0
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : iceTestResult.srflx > 0
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              <div className="font-mono font-semibold mb-0.5">
                Host: {iceTestResult.host} · STUN (srflx): {iceTestResult.srflx} · TURN (relay): {iceTestResult.relay}
              </div>
              <div>{iceTestResult.summary}</div>
            </div>
          )}

          <div className="space-y-2">
            {form.iceServers.map((srv, idx) => (
              <div
                key={idx}
                className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-12 gap-2 items-center p-2.5 rounded-lg bg-slate-50 border border-gray-200"
              >
                <input
                  type="text"
                  disabled={!canEdit}
                  value={Array.isArray(srv.urls) ? srv.urls.join(',') : srv.urls}
                  onChange={(e) => updateIceServer(idx, { urls: e.target.value })}
                  placeholder="stun:stun.l.google.com:19302 atau turn:turn.domain.com:3478"
                  className="sm:col-span-2 md:col-span-5 h-9 md:h-8 px-2.5 rounded border border-gray-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-500 min-w-0"
                />
                <input
                  type="text"
                  disabled={!canEdit}
                  value={srv.username || ''}
                  onChange={(e) => updateIceServer(idx, { username: e.target.value })}
                  placeholder="Username TURN (opsional)"
                  className="md:col-span-3 h-9 md:h-8 px-2.5 rounded border border-gray-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-500 min-w-0"
                />
                <input
                  type="password"
                  disabled={!canEdit}
                  value={srv.credential || ''}
                  onChange={(e) => updateIceServer(idx, { credential: e.target.value })}
                  placeholder="Credential TURN (opsional)"
                  className="md:col-span-3 h-9 md:h-8 px-2.5 rounded border border-gray-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-500 min-w-0"
                />
                <div className="sm:col-span-2 md:col-span-1 flex justify-end">
                  {canEdit && form.iceServers.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeIceServer(idx)}
                      title="Hapus server"
                      className="h-9 w-9 md:h-8 md:w-8 rounded border border-gray-200 bg-white hover:bg-rose-50 hover:text-rose-600 text-gray-500 inline-flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-3 p-3 rounded-lg bg-slate-50 border border-gray-200 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h5 className="text-xs font-semibold text-gray-900">
                  Cloudflare Realtime TURN (Opsional · Port 443)
                </h5>
                <p className="text-[11px] text-gray-500">
                  Isi Token ID dan API Token Cloudflare TURN agar koneksi mobile/4G melewati relay global port 443, atau biarkan kosong untuk memakai server TURN bawaan / WebSocket Media Relay otomatis.
                </p>
              </div>
              <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                WebSocket Relay Cadangan Aktif
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                disabled={!canEdit}
                value={form.cloudflareTurnTokenId || ''}
                onChange={(e) => setForm({ ...form, cloudflareTurnTokenId: e.target.value })}
                placeholder="Cloudflare TURN Token ID"
                className="h-9 md:h-8 px-2.5 rounded border border-gray-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-500 min-w-0"
              />
              <input
                type="password"
                disabled={!canEdit}
                value={form.cloudflareTurnApiToken || ''}
                onChange={(e) => setForm({ ...form, cloudflareTurnApiToken: e.target.value })}
                placeholder="Cloudflare TURN API Token"
                className="h-9 md:h-8 px-2.5 rounded border border-gray-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-500 min-w-0"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
