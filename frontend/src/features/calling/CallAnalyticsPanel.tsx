import React, { useCallback, useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import api from '../../services/api';
import { subscribeLiveEvent } from '../../services/liveEvents';
import type { CallAnalytics } from '../../types';

interface CallAnalyticsPanelProps {
  period: string;
  channel: string;
  session?: string;
}

const CHANNEL_LABELS: Record<string, string> = {
  WHATSAPP: 'WhatsApp',
  WHATSAPP_CLOUD: 'WhatsApp Official',
  INSTAGRAM: 'Instagram',
  FACEBOOK: 'Facebook',
  TELEGRAM: 'Telegram',
  THREADS: 'Threads',
};

function formatDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}j ${String(m).padStart(2, '0')}m`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function RatingStars({ value, size = 'w-3.5 h-3.5' }: { value: number; size?: string }) {
  return (
    <span className="inline-flex items-center gap-0.5" aria-label={`${value} dari 5 bintang`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star
          key={n}
          className={`${size} ${n <= Math.round(value) ? 'fill-amber-400 text-amber-500' : 'text-gray-300'}`}
        />
      ))}
    </span>
  );
}

export const CallAnalyticsPanel: React.FC<CallAnalyticsPanelProps> = ({
  period,
  channel,
  session = 'all',
}) => {
  const [data, setData] = useState<CallAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getCallAnalytics({
        period: period !== 'all' ? period : undefined,
        channel: channel !== 'all' ? channel : undefined,
        session: session !== 'all' ? session : undefined,
      });
      setData(res);
      setError(null);
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Gagal memuat analitik panggilan.');
    } finally {
      setLoading(false);
    }
  }, [period, channel, session]);

  useEffect(() => {
    setLoading(true);
    void load();
    return subscribeLiveEvent('calls:update', (evt) => {
      const action = evt?.data?.action;
      if (action === 'ended' || action === 'feedback_submitted' || action === 'rejected') {
        void load();
      }
    });
  }, [load]);

  const maxDist = data ? Math.max(1, ...[1, 2, 3, 4, 5].map((n) => data.distribution[n] || 0)) : 1;

  return (
    <div className="bg-white rounded-lg border border-gray-200 p-3.5 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-gray-900 text-sm">
            Analitik Panggilan Suara &amp; Video
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Jumlah panggilan, durasi, dan penilaian pengalaman yang diberikan pelanggan setelah panggilan.
          </p>
        </div>
        {data && (data.excludedCount || 0) > 0 && (
          <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-gray-100 border border-gray-200 text-[11px] text-gray-600">
            {data.excludedCount} panggilan Non-Penilaian dikecualikan
          </span>
        )}
      </div>

      {loading && !data ? (
        <p className="text-xs text-gray-500 py-4">Memuat analitik panggilan...</p>
      ) : error ? (
        <p className="text-xs text-rose-600 py-4">{error}</p>
      ) : !data || data.total === 0 ? (
        <p className="text-xs text-gray-500 py-4">
          Belum ada panggilan pada periode ini. Data muncul setelah CS melakukan atau menerima panggilan.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="rounded-lg border border-gray-200 p-3">
              <p className="text-[11px] text-gray-500">Total Panggilan</p>
              <p className="text-xl font-semibold text-gray-900 tabular-nums">{data.total}</p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                {data.voiceCount} suara, {data.videoCount} video
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3">
              <p className="text-[11px] text-gray-500">Tersambung</p>
              <p className="text-xl font-semibold text-gray-900 tabular-nums">
                {data.answerRate}%
              </p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                {data.answered} tersambung, {data.missed} tak terjawab, {data.rejected} ditolak
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3">
              <p className="text-[11px] text-gray-500">Rata-rata Durasi</p>
              <p className="text-xl font-semibold text-gray-900 tabular-nums font-mono">
                {formatDuration(data.avgDurationSec)}
              </p>
              <p className="text-[11px] text-gray-500 mt-0.5">
                Total {formatDuration(data.totalDurationSec)}
              </p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3">
              <p className="text-[11px] text-gray-500">Skor Penilaian Panggilan</p>
              {data.avgRating !== null ? (
                <>
                  <p className="text-xl font-semibold text-gray-900 tabular-nums">
                    {data.avgRating}
                    <span className="text-xs font-normal text-gray-400"> / 5</span>
                  </p>
                  <p className="text-[11px] text-gray-500 mt-0.5">
                    {data.feedbackCount} penilaian ({data.feedbackRate}% dari panggilan tersambung)
                  </p>
                  {data.byMediaType && (
                    <p className="text-[11px] text-gray-500 mt-0.5 tabular-nums">
                      Suara: {data.byMediaType.VOICE.avgRating !== null ? `${data.byMediaType.VOICE.avgRating}/5` : '-'}
                      {' · '}
                      Video: {data.byMediaType.VIDEO.avgRating !== null ? `${data.byMediaType.VIDEO.avgRating}/5` : '-'}
                    </p>
                  )}
                </>
              ) : (
                <>
                  <p className="text-xl font-semibold text-gray-400">-</p>
                  <p className="text-[11px] text-gray-500 mt-0.5">Belum ada penilaian</p>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-800">Sebaran Penilaian</h4>
              {[5, 4, 3, 2, 1].map((n) => {
                const count = data.distribution[n] || 0;
                return (
                  <div key={n} className="flex items-center gap-2 text-xs">
                    <span className="w-6 text-gray-600 tabular-nums">{n}</span>
                    <div className="flex-1 h-2 rounded bg-gray-100 overflow-hidden">
                      <div
                        className="h-full bg-amber-400"
                        style={{ width: `${(count / maxDist) * 100}%` }}
                      />
                    </div>
                    <span className="w-8 text-right text-gray-600 tabular-nums">{count}</span>
                  </div>
                );
              })}
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-800">Per Channel</h4>
              <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                {data.byChannel.map((ch) => (
                  <div key={ch.channel} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <span className="font-medium text-gray-800 truncate">
                      {CHANNEL_LABELS[ch.channel] || ch.channel}
                    </span>
                    <span className="text-gray-500 tabular-nums shrink-0">
                      {ch.count} panggilan
                      {ch.avgRating !== null ? ` · ${ch.avgRating}/5` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-800">Per Agen CS</h4>
              {data.byAgent.length === 0 ? (
                <p className="text-xs text-gray-500">Belum ada panggilan yang ditangani agen.</p>
              ) : (
                <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                  {data.byAgent.slice(0, 6).map((ag) => (
                    <div key={ag.agentName} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                      <span className="font-medium text-gray-800 truncate">{ag.agentName}</span>
                      <span className="text-gray-500 tabular-nums shrink-0">
                        {ag.count} panggilan
                        {ag.avgRating !== null ? ` · ${ag.avgRating}/5` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {data.byCriteria && data.byCriteria.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-gray-800">Skor per Kriteria Panggilan</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {data.byCriteria.map((crit) => (
                  <div
                    key={crit.key}
                    className="rounded-lg border border-gray-200 p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-gray-800 truncate">{crit.label}</span>
                      <span className="font-semibold text-gray-900 tabular-nums shrink-0">
                        {crit.avgScore} / 5
                      </span>
                    </div>
                    <div className="h-1.5 rounded bg-gray-100 overflow-hidden">
                      <div
                        className="h-full bg-amber-400"
                        style={{ width: `${Math.min(100, (crit.avgScore / 5) * 100)}%` }}
                      />
                    </div>
                    <p className="text-[10px] text-gray-500">{crit.count} penilaian</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-gray-800">Ulasan Pelanggan Terbaru</h4>
            {data.recentFeedback.length === 0 ? (
              <p className="text-xs text-gray-500">
                Belum ada ulasan. Pelanggan diminta menilai pengalaman setelah panggilan berakhir.
              </p>
            ) : (
              <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                {data.recentFeedback.map((fb) => {
                  const score = fb.overallScore ?? fb.rating;
                  return (
                    <div key={fb.id} className="px-3 py-2.5 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-xs font-semibold text-gray-900 truncate">
                            {fb.contactName}
                          </span>
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 text-[10px] font-medium text-slate-700 shrink-0">
                            {fb.mediaType === 'VIDEO' ? 'Video' : 'Suara'}
                          </span>
                          <span className="text-[10px] text-gray-500 shrink-0">
                            {CHANNEL_LABELS[fb.channel] || fb.channel}
                            {fb.agentName ? ` · ${fb.agentName}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <RatingStars value={score} />
                          <span className="text-[11px] font-semibold text-gray-700 tabular-nums">
                            {score}
                          </span>
                          <span className="text-[10px] text-gray-400 font-mono">
                            {new Date(fb.submittedAt).toLocaleString('id-ID', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                      </div>
                      {fb.criteriaDetails && fb.criteriaDetails.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {fb.criteriaDetails.map((d) => (
                            <span
                              key={d.key}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-200/70 text-[10px] text-amber-900 tabular-nums"
                            >
                              {d.label}: {d.score}/5
                            </span>
                          ))}
                        </div>
                      )}
                      {fb.comment && (
                        <p className="text-xs text-gray-600 leading-relaxed break-words">
                          {fb.comment}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
