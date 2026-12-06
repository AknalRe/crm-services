import crypto from 'crypto';
import { EventEmitter } from 'events';
import axios from 'axios';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db';
import {
  callPermissions,
  callSessions,
  channelAccounts,
  chatMessages,
  companies,
  contactIdentities,
  contacts,
  conversations,
} from '../db/schema';
import { config } from '../config';
import { liveEvents } from './events.service';
import { OmnichannelType, sendOutboundChannelMessage } from './channel.service';
import { resolveWhatsAppTarget } from './csatSender.service';
import { parseCsatSurveyConfig, resolveCsatProfileForConversation } from './csat.service';
import { fromWahaChatId, normalizePhoneNumber } from './phone.utils';
import { getActiveCompanyId, getCompanySettingMap, upsertCompanySetting } from './tenantContext';
import { isPrivateOrInternalUrl, wahaService } from './waha.service';
import { saveBase64MediaFile, saveMediaBufferFile } from '../routes/media';

export type CallProvider = 'WEBRTC_ROOM' | 'META_CLOUD';
export type CallMediaType = 'VOICE' | 'VIDEO';
export type CallDirection = 'INBOUND' | 'OUTBOUND';
export type CallStatus =
  | 'INITIATED'
  | 'RINGING'
  | 'ACTIVE'
  | 'ENDED'
  | 'MISSED'
  | 'REJECTED'
  | 'FAILED';

export interface CallIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface CallFeedbackCriterion {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  isActive: boolean;
}

export interface CallFeedbackSurveyConfig {
  greetingText: string;
  feedbackPlaceholder: string;
  submitButtonText: string;
  thankYouTitle: string;
  thankYouMessage: string;
  requireFeedbackOnLow: boolean;
  scaleLabels: Record<string, string>;
  criteria: CallFeedbackCriterion[];
}

export interface CallConfig {
  enabled: boolean;
  allowVideoCall: boolean;
  wahaAutoRejectInbound: boolean;
  wahaInboundReplyTemplate: string;
  outboundInviteTemplate: string;
  metaPermissionTemplate: string;
  metaRingTimeoutSeconds: number;
  guestLinkExpiryMinutes: number;
  brandName: string;
  publicBaseUrl: string;
  autoSendCsatOnCallEnd: boolean;
  feedbackSurvey: CallFeedbackSurveyConfig;
  iceServers: CallIceServer[];
  cloudflareTurnTokenId?: string;
  cloudflareTurnApiToken?: string;
}

export interface ChannelCallCapabilities {
  enabled: boolean;
  channel: string;
  isGroup: boolean;
  disabledReason?: string | null;
  voiceOutbound: {
    supported: boolean;
    mode: CallProvider;
    fallbackMode?: CallProvider | null;
    requiresPermission: boolean;
    permissionStatus: 'NONE' | 'PENDING' | 'GRANTED' | 'REVOKED' | 'EXPIRED';
    permissionExpiresAt?: string | null;
  };
  voiceInbound: {
    supported: boolean;
    mode: CallProvider;
    autoRedirectLink?: boolean;
  };
  videoOutbound: {
    supported: boolean;
    mode: 'WEBRTC_ROOM';
  };
}

export interface CallParticipantInfo {
  participantId: string;
  role: 'agent' | 'guest';
  displayName: string;
  joinedAt: string;
  muted?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
}

export interface CallSignalPayload {
  kind:
    | 'offer'
    | 'answer'
    | 'ice'
    | 'renegotiate'
    | 'status'
    | 'rejoin'
    | 'participant_joined'
    | 'participant_left'
    | 'participant_state'
    | 'roster';
  sdp?: string;
  candidate?: Record<string, unknown>;
  status?: CallStatus;
  mediaType?: CallMediaType;
  from: 'agent' | 'guest' | 'meta' | 'system';
  fromParticipantId?: string;
  fromDisplayName?: string;
  toParticipantId?: string;
  participant?: CallParticipantInfo;
  participants?: CallParticipantInfo[];
  muted?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
  sentAt: string;
}

export interface MetaWebhookCallEvent {
  callId: string;
  event: 'connect' | 'terminate' | 'unknown';
  direction?: string;
  from?: string;
  to?: string;
  sdp?: string;
  sdpType?: string;
  status?: string;
  raw: any;
}

export interface MetaPermissionReplyEvent {
  fromPhone: string;
  response: 'GRANTED' | 'REVOKED';
  expirationTimestamp?: number | null;
}

export const DEFAULT_ICE_SERVERS: CallIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function buildEphemeralCoturnCredential(
  secret: string,
  ttlSeconds = 12 * 3600,
  nowSec = Math.floor(Date.now() / 1000)
): { username: string; credential: string } {
  const expiry = nowSec + Math.max(300, Math.round(ttlSeconds));
  const username = `${expiry}:crm`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

export function getEnvTurnServers(): CallIceServer[] {
  const out: CallIceServer[] = [];
  const rawJson = String((config as any).calls?.iceServersJson || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && typeof entry === 'object' && entry.urls) {
            out.push(entry as CallIceServer);
          }
        }
      }
    } catch {
      // Ignore malformed CALL_ICE_SERVERS_JSON
    }
  }
  const turnUrl = String((config as any).calls?.turnUrl || '').trim();
  if (turnUrl) {
    const urlsList = turnUrl.includes(',')
      ? turnUrl
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean)
      : turnUrl;
    const entry: CallIceServer = { urls: urlsList };
    const staticSecret = String((config as any).calls?.turnStaticSecret || '').trim();
    const username = String((config as any).calls?.turnUsername || '').trim();
    const credential = String((config as any).calls?.turnCredential || '').trim();
    if (username && credential) {
      entry.username = username;
      entry.credential = credential;
    } else if (staticSecret) {
      const tempCred = buildEphemeralCoturnCredential(staticSecret);
      entry.username = tempCred.username;
      entry.credential = tempCred.credential;
    } else {
      if (username) entry.username = username;
      if (credential) entry.credential = credential;
    }
    out.push(entry);
  }
  return out;
}

const cloudflareTurnCache = new Map<string, { servers: CallIceServer[]; expiresAt: number }>();

export async function fetchCloudflareTurnServers(
  tokenId: string,
  apiToken: string
): Promise<CallIceServer[]> {
  const cleanId = String(tokenId || '').trim();
  const cleanSecret = String(apiToken || '').trim();
  if (!cleanId || !cleanSecret) return [];

  const cacheKey = `${cleanId}:${cleanSecret.slice(-6)}`;
  const cached = cloudflareTurnCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.servers;
  }

  try {
    const res = await axios.post(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
        cleanId
      )}/credentials/generate-ice-servers`,
      { ttl: 3600 },
      {
        headers: {
          Authorization: `Bearer ${cleanSecret}`,
          'Content-Type': 'application/json',
        },
        timeout: 6000,
      }
    );
    const list = Array.isArray(res.data?.iceServers)
      ? res.data.iceServers
      : res.data?.iceServers
      ? [res.data.iceServers]
      : [];
    const cleaned = sanitizeIceServers(list).filter((s) => hasTurnEntry([s]));
    if (cleaned.length > 0) {
      cloudflareTurnCache.set(cacheKey, {
        servers: cleaned,
        expiresAt: Date.now() + 45 * 60_000,
      });
    }
    return cleaned;
  } catch {
    return cached?.servers || [];
  }
}

function hasTurnEntry(servers: CallIceServer[]): boolean {
  return servers.some((s) => {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    return list.some((u) => /^turns?:/i.test(String(u || '').trim()));
  });
}

export const DEFAULT_CALL_FEEDBACK_SURVEY: CallFeedbackSurveyConfig = {
  greetingText: 'Bagaimana pengalaman Anda dalam panggilan ini?',
  feedbackPlaceholder: 'Ceritakan pengalaman Anda (opsional)',
  submitButtonText: 'Kirim Penilaian',
  thankYouTitle: 'Terima kasih, penilaian Anda sudah kami terima.',
  thankYouMessage: 'Masukan Anda membantu kami meningkatkan kualitas panggilan layanan.',
  requireFeedbackOnLow: false,
  scaleLabels: {
    '1': 'Sangat Buruk',
    '2': 'Kurang Baik',
    '3': 'Cukup',
    '4': 'Baik',
    '5': 'Sangat Baik',
  },
  criteria: [
    {
      key: 'audio_video_quality',
      label: 'Kualitas Suara / Video',
      description: 'Kejernihan audio, video, dan kelancaran sambungan',
      required: true,
      isActive: true,
    },
    {
      key: 'agent_hospitality',
      label: 'Keramahan Agen',
      description: 'Kesopanan dan empati agen selama panggilan',
      required: true,
      isActive: true,
    },
    {
      key: 'solution_clarity',
      label: 'Kejelasan Solusi',
      description: 'Seberapa jelas jawaban atau solusi yang diberikan',
      required: false,
      isActive: true,
    },
  ],
};

export const DEFAULT_CALL_CONFIG: CallConfig = {
  enabled: true,
  allowVideoCall: true,
  wahaAutoRejectInbound: true,
  wahaInboundReplyTemplate:
    'Halo {nama}, panggilan WhatsApp Anda sedang dialihkan ke ruang {tipe_panggilan} CS kami. Klik tautan berikut untuk langsung terhubung:\n{link_panggilan}',
  outboundInviteTemplate:
    'Halo {nama}, tim CS kami mengundang Anda untuk {tipe_panggilan}. Klik tautan berikut untuk bergabung:\n{link_panggilan}',
  metaPermissionTemplate:
    'Halo {nama}, tim CS kami ingin menghubungi Anda melalui panggilan suara WhatsApp. Mohon setujui izin panggilan berikut.',
  metaRingTimeoutSeconds: 18,
  guestLinkExpiryMinutes: 20,
  brandName: '',
  publicBaseUrl: '',
  autoSendCsatOnCallEnd: true,
  feedbackSurvey: DEFAULT_CALL_FEEDBACK_SURVEY,
  iceServers: DEFAULT_ICE_SERVERS,
};

const META_GRAPH_VERSION = 'v22.0';
const WAHA_INBOUND_COOLDOWN_MS = 60_000;
const SIGNAL_BUFFER_TTL_MS = 10 * 60_000;
const MAX_BUFFERED_SIGNALS = 80;

const CHANNEL_LABELS: Record<string, string> = {
  WHATSAPP: 'WhatsApp',
  WHATSAPP_CLOUD: 'WhatsApp Official',
  INSTAGRAM: 'Instagram',
  FACEBOOK: 'Facebook',
  TELEGRAM: 'Telegram',
  THREADS: 'Threads',
};

export function sanitizeIceServers(raw: unknown): CallIceServer[] {
  if (!Array.isArray(raw)) return DEFAULT_ICE_SERVERS.map((s) => ({ ...s }));
  const cleaned: CallIceServer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawUrls = (item as any).urls;
    let urls: string | string[] | null = null;
    if (typeof rawUrls === 'string' && rawUrls.trim()) {
      urls = rawUrls.trim();
    } else if (Array.isArray(rawUrls)) {
      const list = rawUrls.map((u) => String(u || '').trim()).filter(Boolean);
      if (list.length > 0) urls = list;
    }
    if (!urls) continue;
    const entry: CallIceServer = { urls };
    if (typeof (item as any).username === 'string' && (item as any).username.trim()) {
      entry.username = (item as any).username.trim();
    }
    if (typeof (item as any).credential === 'string' && (item as any).credential.trim()) {
      entry.credential = (item as any).credential.trim();
    }
    cleaned.push(entry);
  }
  return cleaned.length > 0 ? cleaned : DEFAULT_ICE_SERVERS.map((s) => ({ ...s }));
}

function sanitizeCallFeedbackSurvey(raw: unknown): CallFeedbackSurveyConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const rawScale = obj.scaleLabels && typeof obj.scaleLabels === 'object' ? obj.scaleLabels : {};
  const scaleLabels: Record<string, string> = {};
  for (const k of ['1', '2', '3', '4', '5']) {
    const val = typeof rawScale[k] === 'string' ? rawScale[k].trim() : '';
    scaleLabels[k] = val || DEFAULT_CALL_FEEDBACK_SURVEY.scaleLabels[k];
  }

  let criteria: CallFeedbackCriterion[] = [];
  if (Array.isArray(obj.criteria)) {
    const seen = new Set<string>();
    for (const item of obj.criteria) {
      if (!item || typeof item !== 'object') continue;
      const rawKey = String(item.key || item.label || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const label = String(item.label || '').trim();
      if (!rawKey || !label || seen.has(rawKey)) continue;
      seen.add(rawKey);
      criteria.push({
        key: rawKey,
        label: label.slice(0, 80),
        description:
          typeof item.description === 'string' && item.description.trim()
            ? item.description.trim().slice(0, 160)
            : undefined,
        required: Boolean(item.required),
        isActive: item.isActive !== false,
      });
    }
  }
  if (criteria.length === 0) {
    criteria = DEFAULT_CALL_FEEDBACK_SURVEY.criteria.map((c) => ({ ...c }));
  }

  return {
    greetingText:
      typeof obj.greetingText === 'string' && obj.greetingText.trim()
        ? obj.greetingText.trim().slice(0, 200)
        : DEFAULT_CALL_FEEDBACK_SURVEY.greetingText,
    feedbackPlaceholder:
      typeof obj.feedbackPlaceholder === 'string' && obj.feedbackPlaceholder.trim()
        ? obj.feedbackPlaceholder.trim().slice(0, 160)
        : DEFAULT_CALL_FEEDBACK_SURVEY.feedbackPlaceholder,
    submitButtonText:
      typeof obj.submitButtonText === 'string' && obj.submitButtonText.trim()
        ? obj.submitButtonText.trim().slice(0, 60)
        : DEFAULT_CALL_FEEDBACK_SURVEY.submitButtonText,
    thankYouTitle:
      typeof obj.thankYouTitle === 'string' && obj.thankYouTitle.trim()
        ? obj.thankYouTitle.trim().slice(0, 160)
        : DEFAULT_CALL_FEEDBACK_SURVEY.thankYouTitle,
    thankYouMessage:
      typeof obj.thankYouMessage === 'string' && obj.thankYouMessage.trim()
        ? obj.thankYouMessage.trim().slice(0, 300)
        : DEFAULT_CALL_FEEDBACK_SURVEY.thankYouMessage,
    requireFeedbackOnLow: Boolean(obj.requireFeedbackOnLow),
    scaleLabels,
    criteria,
  };
}

export function computeCallFeedbackSubmission(params: {
  survey: CallFeedbackSurveyConfig;
  criteriaScores?: Record<string, unknown>;
  fallbackRating?: unknown;
  comment?: string | null;
}): {
  rating: number;
  overallScore: number;
  normalizedScores: Record<string, number>;
  details: Array<{ key: string; label: string; score: number }>;
} {
  const activeCriteria = params.survey.criteria.filter((c) => c.isActive !== false);
  const normalizedScores: Record<string, number> = {};
  const details: Array<{ key: string; label: string; score: number }> = [];

  if (params.criteriaScores && typeof params.criteriaScores === 'object') {
    for (const crit of activeCriteria) {
      const raw = params.criteriaScores[crit.key];
      if (raw === undefined || raw === null || raw === '') {
        if (crit.required) {
          throw new Error(`Penilaian untuk aspek "${crit.label}" wajib diisi (1 - 5).`);
        }
        continue;
      }
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > 5) {
        throw new Error(`Nilai untuk aspek "${crit.label}" harus berupa angka 1 sampai 5.`);
      }
      normalizedScores[crit.key] = num;
      details.push({ key: crit.key, label: crit.label, score: num });
    }
  } else if (activeCriteria.some((c) => c.required) && params.fallbackRating === undefined) {
    throw new Error('Mohon isi semua kriteria penilaian panggilan yang wajib.');
  }

  let overallScore: number;
  let rating: number;
  if (details.length > 0) {
    const sum = details.reduce((acc, d) => acc + d.score, 0);
    overallScore = Math.round((sum / details.length) * 10) / 10;
    rating = Math.min(5, Math.max(1, Math.round(overallScore)));
  } else {
    const num = Math.round(Number(params.fallbackRating));
    if (!Number.isFinite(num) || num < 1 || num > 5) {
      throw new Error('Nilai pengalaman panggilan harus antara 1 sampai 5 bintang.');
    }
    overallScore = num;
    rating = num;
  }

  if (params.survey.requireFeedbackOnLow && overallScore <= 2 && !String(params.comment || '').trim()) {
    throw new Error('Mohon tuliskan alasan penilaian Anda agar kami dapat memperbaikinya.');
  }

  return {
    rating,
    overallScore,
    normalizedScores,
    details,
  };
}

export function sanitizeCallConfig(raw: unknown): CallConfig {
  let obj: any = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  if (!obj || typeof obj !== 'object') {
    return {
      ...DEFAULT_CALL_CONFIG,
      iceServers: DEFAULT_ICE_SERVERS.map((s) => ({ ...s })),
    };
  }

  const ringTimeout = Number.parseInt(String(obj.metaRingTimeoutSeconds ?? ''), 10);
  const expiryMins = Number.parseInt(String(obj.guestLinkExpiryMinutes ?? ''), 10);

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_CALL_CONFIG.enabled,
    allowVideoCall:
      typeof obj.allowVideoCall === 'boolean'
        ? obj.allowVideoCall
        : DEFAULT_CALL_CONFIG.allowVideoCall,
    wahaAutoRejectInbound:
      typeof obj.wahaAutoRejectInbound === 'boolean'
        ? obj.wahaAutoRejectInbound
        : DEFAULT_CALL_CONFIG.wahaAutoRejectInbound,
    wahaInboundReplyTemplate:
      typeof obj.wahaInboundReplyTemplate === 'string' && obj.wahaInboundReplyTemplate.trim()
        ? obj.wahaInboundReplyTemplate.trim()
        : DEFAULT_CALL_CONFIG.wahaInboundReplyTemplate,
    outboundInviteTemplate:
      typeof obj.outboundInviteTemplate === 'string' && obj.outboundInviteTemplate.trim()
        ? obj.outboundInviteTemplate.trim()
        : DEFAULT_CALL_CONFIG.outboundInviteTemplate,
    metaPermissionTemplate:
      typeof obj.metaPermissionTemplate === 'string' && obj.metaPermissionTemplate.trim()
        ? obj.metaPermissionTemplate.trim()
        : DEFAULT_CALL_CONFIG.metaPermissionTemplate,
    metaRingTimeoutSeconds: Number.isFinite(ringTimeout)
      ? Math.max(10, Math.min(30, ringTimeout))
      : DEFAULT_CALL_CONFIG.metaRingTimeoutSeconds,
    guestLinkExpiryMinutes: Number.isFinite(expiryMins)
      ? Math.max(5, Math.min(180, expiryMins))
      : DEFAULT_CALL_CONFIG.guestLinkExpiryMinutes,
    brandName: typeof obj.brandName === 'string' ? obj.brandName.trim() : '',
    publicBaseUrl:
      typeof obj.publicBaseUrl === 'string' ? obj.publicBaseUrl.trim().replace(/\/+$/, '') : '',
    autoSendCsatOnCallEnd:
      typeof obj.autoSendCsatOnCallEnd === 'boolean'
        ? obj.autoSendCsatOnCallEnd
        : DEFAULT_CALL_CONFIG.autoSendCsatOnCallEnd,
    feedbackSurvey: sanitizeCallFeedbackSurvey(obj.feedbackSurvey),
    iceServers: sanitizeIceServers(obj.iceServers),
    cloudflareTurnTokenId:
      typeof obj.cloudflareTurnTokenId === 'string' ? obj.cloudflareTurnTokenId.trim() : '',
    cloudflareTurnApiToken:
      typeof obj.cloudflareTurnApiToken === 'string' ? obj.cloudflareTurnApiToken.trim() : '',
  };
}

export function renderCallTemplate(template: string, vars: Record<string, string>): string {
  let out = String(template || '');
  for (const [key, val] of Object.entries(vars)) {
    out = out.replace(new RegExp(`\\{${key}\\}`, 'gi'), val);
  }
  return out;
}

export function buildPublicCallUrl(baseUrl: string | null | undefined, token: string): string {
  const cleanBase = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/call$/i, '');
  const encoded = encodeURIComponent(token);
  return cleanBase ? `${cleanBase}/call?token=${encoded}` : `/call?token=${encoded}`;
}

export interface CallAnalyticsInputRow {
  id: string;
  channel: string;
  mediaType: string;
  direction: string;
  status: string;
  answeredAt: Date | null;
  durationSec: number;
  agentName: string | null;
  contactName: string;
  feedbackRating: number | null;
  feedbackOverallScore?: number | null;
  criteriaDetails?: Array<{ key: string; label: string; score: number }>;
  feedbackComment: string | null;
  feedbackSubmittedAt: Date | null;
  startedAt: Date;
}

function roundOne(n: number): number {
  return Math.round(n * 10) / 10;
}

export function isCallExcludedFromMetrics(params: {
  convExclude?: boolean | null;
  convIsGroup?: boolean | null;
  convExternalThreadId?: string | null;
  contactExclude?: boolean | null;
}): boolean {
  if (params.convExclude) return true;
  if (params.convIsGroup) return true;
  if (params.convExternalThreadId?.toLowerCase().endsWith('@g.us')) return true;
  if (params.contactExclude) return true;
  return false;
}

export function buildCallAnalytics(rows: CallAnalyticsInputRow[], excludedCount = 0) {
  const total = rows.length;
  const answeredRows = rows.filter((r) => Boolean(r.answeredAt));
  const missed = rows.filter((r) => r.status === 'MISSED').length;
  const rejected = rows.filter((r) => r.status === 'REJECTED').length;
  const failed = rows.filter((r) => r.status === 'FAILED').length;
  const totalDurationSec = answeredRows.reduce((sum, r) => sum + (r.durationSec || 0), 0);

  const ratedRows = rows.filter(
    (r) => typeof r.feedbackRating === 'number' && r.feedbackRating >= 1 && r.feedbackRating <= 5
  );
  const effectiveScore = (r: CallAnalyticsInputRow) =>
    typeof r.feedbackOverallScore === 'number' && r.feedbackOverallScore >= 1 && r.feedbackOverallScore <= 5
      ? r.feedbackOverallScore
      : (r.feedbackRating as number);

  const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of ratedRows) distribution[r.feedbackRating as number] += 1;
  const avgRating = ratedRows.length
    ? roundOne(ratedRows.reduce((s, r) => s + effectiveScore(r), 0) / ratedRows.length)
    : null;

  const byChannelMap = new Map<
    string,
    { channel: string; count: number; answered: number; ratingSum: number; ratingCount: number }
  >();
  const byAgentMap = new Map<
    string,
    { agentName: string; count: number; answered: number; ratingSum: number; ratingCount: number }
  >();
  const byMediaTypeMap = {
    VOICE: { count: 0, answered: 0, ratingSum: 0, ratingCount: 0 },
    VIDEO: { count: 0, answered: 0, ratingSum: 0, ratingCount: 0 },
  };
  const byCriteriaMap = new Map<
    string,
    { key: string; label: string; scoreSum: number; count: number }
  >();

  for (const r of rows) {
    const hasRating = typeof r.feedbackRating === 'number' && r.feedbackRating >= 1 && r.feedbackRating <= 5;
    const score = hasRating ? effectiveScore(r) : 0;

    const mt = r.mediaType === 'VIDEO' ? 'VIDEO' : 'VOICE';
    byMediaTypeMap[mt].count += 1;
    if (r.answeredAt) byMediaTypeMap[mt].answered += 1;
    if (hasRating) {
      byMediaTypeMap[mt].ratingSum += score;
      byMediaTypeMap[mt].ratingCount += 1;
    }

    if (Array.isArray(r.criteriaDetails)) {
      for (const detail of r.criteriaDetails) {
        if (!detail || !detail.key || typeof detail.score !== 'number') continue;
        const existing = byCriteriaMap.get(detail.key) || {
          key: detail.key,
          label: detail.label || detail.key,
          scoreSum: 0,
          count: 0,
        };
        existing.scoreSum += detail.score;
        existing.count += 1;
        byCriteriaMap.set(detail.key, existing);
      }
    }

    const ch = (r.channel || 'WHATSAPP').toUpperCase();
    const c = byChannelMap.get(ch) || { channel: ch, count: 0, answered: 0, ratingSum: 0, ratingCount: 0 };
    c.count += 1;
    if (r.answeredAt) c.answered += 1;
    if (hasRating) {
      c.ratingSum += score;
      c.ratingCount += 1;
    }
    byChannelMap.set(ch, c);

    const agentName = (r.agentName || '').trim();
    if (agentName) {
      const a = byAgentMap.get(agentName) || {
        agentName,
        count: 0,
        answered: 0,
        ratingSum: 0,
        ratingCount: 0,
      };
      a.count += 1;
      if (r.answeredAt) a.answered += 1;
      if (hasRating) {
        a.ratingSum += score;
        a.ratingCount += 1;
      }
      byAgentMap.set(agentName, a);
    }
  }

  const finalizeGroup = <T extends { count: number; answered: number; ratingSum: number; ratingCount: number }>(
    g: T
  ) => ({
    ...g,
    avgRating: g.ratingCount ? roundOne(g.ratingSum / g.ratingCount) : null,
  });

  return {
    total,
    excludedCount,
    answered: answeredRows.length,
    missed,
    rejected,
    failed,
    answerRate: total ? roundOne((answeredRows.length / total) * 100) : 0,
    inbound: rows.filter((r) => r.direction === 'INBOUND').length,
    outbound: rows.filter((r) => r.direction === 'OUTBOUND').length,
    voiceCount: byMediaTypeMap.VOICE.count,
    videoCount: byMediaTypeMap.VIDEO.count,
    totalDurationSec,
    avgDurationSec: answeredRows.length ? Math.round(totalDurationSec / answeredRows.length) : 0,
    feedbackCount: ratedRows.length,
    feedbackRate: answeredRows.length ? roundOne((ratedRows.length / answeredRows.length) * 100) : 0,
    avgRating,
    distribution,
    byMediaType: {
      VOICE: finalizeGroup(byMediaTypeMap.VOICE),
      VIDEO: finalizeGroup(byMediaTypeMap.VIDEO),
    },
    byCriteria: Array.from(byCriteriaMap.values()).map((item) => ({
      key: item.key,
      label: item.label,
      avgScore: roundOne(item.scoreSum / item.count),
      count: item.count,
    })),
    byChannel: Array.from(byChannelMap.values())
      .map(finalizeGroup)
      .sort((a, b) => b.count - a.count),
    byAgent: Array.from(byAgentMap.values())
      .map(finalizeGroup)
      .sort((a, b) => b.count - a.count),
    recentFeedback: ratedRows
      .slice()
      .sort(
        (a, b) =>
          (b.feedbackSubmittedAt?.getTime() || b.startedAt.getTime()) -
          (a.feedbackSubmittedAt?.getTime() || a.startedAt.getTime())
      )
      .slice(0, 10)
      .map((r) => ({
        id: r.id,
        contactName: r.contactName,
        channel: (r.channel || 'WHATSAPP').toUpperCase(),
        mediaType: r.mediaType,
        agentName: r.agentName,
        rating: r.feedbackRating as number,
        overallScore: effectiveScore(r),
        criteriaDetails: r.criteriaDetails || [],
        comment: r.feedbackComment,
        durationSec: r.durationSec,
        submittedAt: (r.feedbackSubmittedAt || r.startedAt).toISOString(),
      })),
  };
}

export function formatCallDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function resolveChannelCallCapabilities(params: {
  channel: string;
  isGroup?: boolean;
  callConfig: CallConfig;
  metaPermissionStatus?: string | null;
  metaPermissionExpiresAt?: Date | string | null;
}): ChannelCallCapabilities {
  const channel = String(params.channel || 'WHATSAPP').trim().toUpperCase();
  const isGroup = Boolean(params.isGroup);

  if (!params.callConfig.enabled) {
    return {
      enabled: false,
      channel,
      isGroup,
      disabledReason: 'Fitur panggilan suara dan video sedang dinonaktifkan di Pengaturan.',
      voiceOutbound: {
        supported: false,
        mode: 'WEBRTC_ROOM',
        requiresPermission: false,
        permissionStatus: 'NONE',
      },
      voiceInbound: { supported: false, mode: 'WEBRTC_ROOM' },
      videoOutbound: { supported: false, mode: 'WEBRTC_ROOM' },
    };
  }

  if (isGroup) {
    return {
      enabled: true,
      channel,
      isGroup: true,
      voiceOutbound: {
        supported: true,
        mode: 'WEBRTC_ROOM',
        requiresPermission: false,
        permissionStatus: 'NONE',
      },
      voiceInbound: { supported: false, mode: 'WEBRTC_ROOM' },
      videoOutbound: { supported: params.callConfig.allowVideoCall, mode: 'WEBRTC_ROOM' },
    };
  }

  if (channel === 'WHATSAPP_CLOUD') {
    const rawPerm = String(params.metaPermissionStatus || 'NONE').toUpperCase();
    const expDate = params.metaPermissionExpiresAt
      ? new Date(params.metaPermissionExpiresAt)
      : null;
    const isExpired =
      rawPerm === 'GRANTED' && expDate && !Number.isNaN(expDate.getTime()) && expDate.getTime() < Date.now();
    const permissionStatus = (
      isExpired
        ? 'EXPIRED'
        : rawPerm === 'PENDING' || rawPerm === 'GRANTED' || rawPerm === 'REVOKED' || rawPerm === 'EXPIRED'
        ? rawPerm
        : 'NONE'
    ) as ChannelCallCapabilities['voiceOutbound']['permissionStatus'];

    return {
      enabled: true,
      channel,
      isGroup: false,
      voiceOutbound: {
        supported: true,
        mode: 'META_CLOUD',
        fallbackMode: 'WEBRTC_ROOM',
        requiresPermission: true,
        permissionStatus,
        permissionExpiresAt: expDate ? expDate.toISOString() : null,
      },
      voiceInbound: {
        supported: true,
        mode: 'META_CLOUD',
      },
      videoOutbound: {
        supported: params.callConfig.allowVideoCall,
        mode: 'WEBRTC_ROOM',
      },
    };
  }

  if (channel === 'WHATSAPP') {
    return {
      enabled: true,
      channel,
      isGroup: false,
      voiceOutbound: {
        supported: true,
        mode: 'WEBRTC_ROOM',
        requiresPermission: false,
        permissionStatus: 'NONE',
      },
      voiceInbound: {
        supported: true,
        mode: 'WEBRTC_ROOM',
        autoRedirectLink: params.callConfig.wahaAutoRejectInbound,
      },
      videoOutbound: {
        supported: params.callConfig.allowVideoCall,
        mode: 'WEBRTC_ROOM',
      },
    };
  }

  // INSTAGRAM, FACEBOOK, TELEGRAM, THREADS
  return {
    enabled: true,
    channel,
    isGroup: false,
    voiceOutbound: {
      supported: true,
      mode: 'WEBRTC_ROOM',
      requiresPermission: false,
      permissionStatus: 'NONE',
    },
    voiceInbound: {
      supported: false,
      mode: 'WEBRTC_ROOM',
    },
    videoOutbound: {
      supported: params.callConfig.allowVideoCall,
      mode: 'WEBRTC_ROOM',
    },
  };
}

export function extractMetaWebhookCallEvents(val: any): MetaWebhookCallEvent[] {
  const list: any[] = Array.isArray(val?.calls) ? val.calls : [];
  const results: MetaWebhookCallEvent[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const callId = String(item.id || item.call_id || '').trim();
    if (!callId) continue;
    const rawEvent = String(item.event || '').trim().toLowerCase();
    const event: MetaWebhookCallEvent['event'] =
      rawEvent === 'connect'
        ? 'connect'
        : rawEvent === 'terminate'
        ? 'terminate'
        : 'unknown';
    results.push({
      callId,
      event,
      direction: item.direction ? String(item.direction).toUpperCase() : undefined,
      from: item.from ? String(item.from).trim() : undefined,
      to: item.to ? String(item.to).trim() : undefined,
      sdp: item.session?.sdp ? String(item.session.sdp) : undefined,
      sdpType: item.session?.sdp_type ? String(item.session.sdp_type).toLowerCase() : undefined,
      status: item.status ? String(item.status).toUpperCase() : undefined,
      raw: item,
    });
  }
  return results;
}

export function extractMetaPermissionReplies(val: any): MetaPermissionReplyEvent[] {
  const out: MetaPermissionReplyEvent[] = [];
  const messages: any[] = Array.isArray(val?.messages) ? val.messages : [];
  for (const msg of messages) {
    const fromPhone = String(msg?.from || '').replace(/\D/g, '');
    if (!fromPhone) continue;
    const reply = msg?.interactive?.call_permission_reply;
    if (!reply || typeof reply !== 'object') continue;
    const rawResp = String(reply.response || '').trim().toLowerCase();
    const response: 'GRANTED' | 'REVOKED' =
      rawResp === 'accept' || rawResp === 'allow' || rawResp === 'granted' ? 'GRANTED' : 'REVOKED';
    const expTs =
      typeof reply.expiration_timestamp === 'number'
        ? reply.expiration_timestamp
        : Number.parseInt(String(reply.expiration_timestamp || ''), 10);
    out.push({
      fromPhone,
      response,
      expirationTimestamp: Number.isFinite(expTs) && expTs > 0 ? expTs : null,
    });
  }
  return out;
}

interface BufferedCallRoom {
  forGuest: CallSignalPayload[];
  forAgent: CallSignalPayload[];
  forParticipant: Map<string, CallSignalPayload[]>;
  participants: Map<string, CallParticipantInfo>;
  updatedAt: number;
}

class CallSignalHub {
  private emitter = new EventEmitter();
  private buffers = new Map<string, BufferedCallRoom>();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  private pruneStale() {
    const now = Date.now();
    for (const [id, room] of this.buffers.entries()) {
      if (now - room.updatedAt > SIGNAL_BUFFER_TTL_MS) {
        this.buffers.delete(id);
      }
    }
  }

  private getOrCreate(callId: string): BufferedCallRoom {
    this.pruneStale();
    let room = this.buffers.get(callId);
    if (!room) {
      room = {
        forGuest: [],
        forAgent: [],
        forParticipant: new Map(),
        participants: new Map(),
        updatedAt: Date.now(),
      };
      this.buffers.set(callId, room);
    }
    room.updatedAt = Date.now();
    return room;
  }

  public upsertParticipant(callId: string, participant: CallParticipantInfo): CallParticipantInfo[] {
    const room = this.getOrCreate(callId);
    const existing = room.participants.get(participant.participantId);
    const merged: CallParticipantInfo = {
      ...existing,
      ...participant,
      joinedAt: existing?.joinedAt || participant.joinedAt,
    };
    room.participants.set(participant.participantId, merged);
    return this.getParticipants(callId);
  }

  public updateParticipantState(
    callId: string,
    participantId: string,
    patch: Partial<Pick<CallParticipantInfo, 'muted' | 'videoEnabled' | 'screenSharing' | 'displayName'>>
  ): CallParticipantInfo | null {
    const room = this.buffers.get(callId);
    if (!room) return null;
    const existing = room.participants.get(participantId);
    if (!existing) return null;
    const updated: CallParticipantInfo = {
      ...existing,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
      ...(patch.videoEnabled !== undefined ? { videoEnabled: patch.videoEnabled } : {}),
      ...(patch.screenSharing !== undefined ? { screenSharing: patch.screenSharing } : {}),
    };
    room.participants.set(participantId, updated);
    room.updatedAt = Date.now();
    return updated;
  }

  public removeParticipant(
    callId: string,
    participantId: string
  ): { removed: CallParticipantInfo | null; participants: CallParticipantInfo[] } {
    const room = this.buffers.get(callId);
    if (!room) {
      return { removed: null, participants: [] };
    }
    const existing = room.participants.get(participantId) || null;
    room.participants.delete(participantId);
    room.forParticipant.delete(participantId);
    room.updatedAt = Date.now();
    return { removed: existing, participants: this.getParticipants(callId) };
  }

  public getParticipants(callId: string): CallParticipantInfo[] {
    const room = this.buffers.get(callId);
    if (!room) return [];
    return Array.from(room.participants.values());
  }

  public pushToGuest(callId: string, signal: CallSignalPayload) {
    const room = this.getOrCreate(callId);
    if (signal.toParticipantId && !signal.toParticipantId.startsWith('agent')) {
      this.pushToParticipant(callId, signal.toParticipantId, signal);
      return;
    }
    room.forGuest.push(signal);
    if (room.forGuest.length > MAX_BUFFERED_SIGNALS) {
      room.forGuest.splice(0, room.forGuest.length - MAX_BUFFERED_SIGNALS);
    }
    this.emitter.emit(`guest:${callId}`, signal);
  }

  public pushToParticipant(callId: string, participantId: string, signal: CallSignalPayload) {
    const room = this.getOrCreate(callId);
    let list = room.forParticipant.get(participantId);
    if (!list) {
      list = [];
      room.forParticipant.set(participantId, list);
    }
    list.push(signal);
    if (list.length > MAX_BUFFERED_SIGNALS) {
      list.splice(0, list.length - MAX_BUFFERED_SIGNALS);
    }
    this.emitter.emit(`guest:${callId}:${participantId}`, signal);
  }

  public emitToGuestOnly(callId: string, signal: CallSignalPayload) {
    this.emitter.emit(`guest:${callId}`, signal);
  }

  public clearRoomForRejoin(callId: string, agentParticipantId?: string) {
    const room = this.buffers.get(callId);
    if (room) {
      room.forAgent = [];
      if (agentParticipantId) {
        for (const list of room.forParticipant.values()) {
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i].fromParticipantId === agentParticipantId) {
              list.splice(i, 1);
            }
          }
        }
      } else {
        room.forGuest = [];
      }
      room.updatedAt = Date.now();
    }
  }

  public pushToAgent(callId: string, companyId: string, signal: CallSignalPayload) {
    const room = this.getOrCreate(callId);
    room.forAgent.push(signal);
    if (room.forAgent.length > MAX_BUFFERED_SIGNALS) {
      room.forAgent.splice(0, room.forAgent.length - MAX_BUFFERED_SIGNALS);
    }
    liveEvents.emitForCompany(companyId, 'calls:signal', {
      callId,
      signal,
    });
  }

  public subscribeGuest(
    callId: string,
    listener: (signal: CallSignalPayload) => void,
    replayBuffered = true,
    participantId?: string
  ): () => void {
    const room = this.buffers.get(callId);
    if (replayBuffered && room) {
      if (participantId) {
        const list = room.forParticipant.get(participantId);
        if (list && list.length > 0) {
          for (const sig of list) {
            listener(sig);
          }
          room.forParticipant.delete(participantId);
        }
      } else {
        for (const sig of room.forGuest) {
          listener(sig);
        }
      }
    }
    const broadcastEvent = `guest:${callId}`;
    const directEvent = participantId ? `guest:${callId}:${participantId}` : null;
    this.emitter.on(broadcastEvent, listener);
    if (directEvent) {
      this.emitter.on(directEvent, listener);
    }
    return () => {
      this.emitter.off(broadcastEvent, listener);
      if (directEvent) {
        this.emitter.off(directEvent, listener);
      }
    };
  }

  public getBufferedForAgent(callId: string, participantId?: string): CallSignalPayload[] {
    const room = this.buffers.get(callId);
    if (!room) return [];
    if (!participantId) return [...room.forAgent];
    return room.forAgent.filter(
      (s) => !s.toParticipantId || s.toParticipantId === participantId || s.toParticipantId === 'agent'
    );
  }

  public getBufferedForGuest(callId: string, participantId?: string): CallSignalPayload[] {
    const room = this.buffers.get(callId);
    if (!room) return [];
    if (participantId) {
      const targeted = room.forParticipant.get(participantId) || [];
      room.forParticipant.delete(participantId);
      return [...targeted];
    }
    return [...room.forGuest];
  }

  public clear(callId: string) {
    this.buffers.delete(callId);
  }
}

export const callSignalHub = new CallSignalHub();

const wahaInboundCooldown = new Map<string, number>();
const metaRingTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function resetWahaInboundCooldownForTests() {
  wahaInboundCooldown.clear();
}

export function checkAndTouchWahaInboundCooldown(
  companyId: string,
  session: string,
  from: string,
  now = Date.now()
): boolean {
  const key = `${companyId}:${session}:${from}`.toLowerCase();
  const expiresAt = wahaInboundCooldown.get(key) || 0;
  if (expiresAt > now) {
    return false;
  }
  wahaInboundCooldown.set(key, now + WAHA_INBOUND_COOLDOWN_MS);
  return true;
}

function clearMetaRingTimer(callId: string) {
  const existing = metaRingTimers.get(callId);
  if (existing) {
    clearTimeout(existing);
    metaRingTimers.delete(callId);
  }
}

function parseMetaJson(raw: string | null | undefined): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function buildCallSummaryBody(params: {
  mediaType: CallMediaType;
  direction: CallDirection;
  status: CallStatus;
  durationSec?: number;
  provider?: CallProvider;
}): string {
  const typeLabel = params.mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara';
  const dirLabel = params.direction === 'INBOUND' ? 'Masuk' : 'Keluar';
  switch (params.status) {
    case 'ACTIVE':
      return `${typeLabel} ${dirLabel} sedang berlangsung`;
    case 'ENDED':
      return `${typeLabel} ${dirLabel} selesai (${formatCallDuration(params.durationSec || 0)})`;
    case 'MISSED':
      return `${typeLabel} ${dirLabel} tidak terjawab`;
    case 'REJECTED':
      return `${typeLabel} ${dirLabel} ditolak`;
    case 'FAILED':
      return `${typeLabel} ${dirLabel} gagal tersambung`;
    case 'RINGING':
    case 'INITIATED':
    default:
      return params.provider === 'WEBRTC_ROOM'
        ? `Undangan ${typeLabel} ${dirLabel} dikirim`
        : `${typeLabel} ${dirLabel} berdering`;
  }
}

export function pickBestPublicCallBaseUrl(params: {
  configuredCallBaseUrl?: string | null;
  clientBaseUrl?: string | null;
  requestBaseUrl?: string | null;
  detectedCallBaseUrl?: string | null;
  detectedWahaBaseUrl?: string | null;
  csatBaseUrl?: string | null;
  metaPublicBaseUrl?: string | null;
  frontendUrl?: string | null;
}): string {
  const ordered = [
    params.configuredCallBaseUrl,
    params.clientBaseUrl,
    params.requestBaseUrl,
    params.detectedCallBaseUrl,
    params.detectedWahaBaseUrl,
    params.csatBaseUrl,
    params.metaPublicBaseUrl,
    params.frontendUrl,
  ];

  // First pass: prefer valid public (non-private, non-localhost) HTTP(S) URLs
  for (const raw of ordered) {
    const clean = String(raw || '').trim().replace(/\/+$/, '');
    if (clean && /^https?:\/\//i.test(clean) && !isPrivateOrInternalUrl(clean)) {
      return clean;
    }
  }

  // Fallback for local development when all URLs are localhost/private
  for (const raw of ordered) {
    const clean = String(raw || '').trim().replace(/\/+$/, '');
    if (clean && /^https?:\/\//i.test(clean)) {
      return clean;
    }
  }

  return '';
}

async function resolvePublicBaseUrlForCompany(
  companyId: string,
  requestBaseUrl?: string | null,
  clientBaseUrl?: string | null
): Promise<string> {
  const settings = await getCompanySettingMap(companyId);
  const callCfg = sanitizeCallConfig(settings.call_config);

  // Remember observed public browser URL so inbound WAHA webhooks use the exact CRM domain
  const observedPublic = [clientBaseUrl, requestBaseUrl]
    .map((u) => String(u || '').trim().replace(/\/+$/, ''))
    .find((u) => Boolean(u) && /^https?:\/\//i.test(u) && !isPrivateOrInternalUrl(u));
  if (observedPublic && observedPublic !== settings.call_detected_public_url) {
    void upsertCompanySetting('call_detected_public_url', observedPublic, companyId).catch(() => {});
  }

  return pickBestPublicCallBaseUrl({
    configuredCallBaseUrl: callCfg.publicBaseUrl,
    clientBaseUrl,
    requestBaseUrl,
    detectedCallBaseUrl: observedPublic || settings.call_detected_public_url,
    detectedWahaBaseUrl: settings.waha_detected_public_url,
    csatBaseUrl: settings.csat_base_url,
    metaPublicBaseUrl: config.meta.publicBaseUrl,
    frontendUrl: config.frontendUrl,
  });
}

async function postMetaGraph(
  phoneNumberId: string,
  accessToken: string,
  endpoint: string,
  body: Record<string, any>
): Promise<any> {
  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}/${endpoint}`;
  try {
    const res = await axios.post(url, body, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 15_000,
    });
    return res.data;
  } catch (err: any) {
    const apiErr = err?.response?.data?.error;
    const message =
      apiErr?.error_user_msg ||
      apiErr?.message ||
      err?.message ||
      'Permintaan ke WhatsApp Cloud API gagal';
    const wrapped: any = new Error(message);
    wrapped.statusCode = err?.response?.status || 502;
    wrapped.metaError = apiErr || null;
    throw wrapped;
  }
}

export class CallService {
  public async rememberPublicBaseUrl(
    rawBaseUrl?: string | null,
    companyIdOverride?: string
  ): Promise<void> {
    const clean = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!clean || !/^https?:\/\//i.test(clean) || isPrivateOrInternalUrl(clean)) return;
    const companyId = getActiveCompanyId(companyIdOverride);
    try {
      await upsertCompanySetting('call_detected_public_url', clean, companyId);
    } catch {
      // Ignore persistence errors
    }
  }

  public async getCallConfig(companyIdOverride?: string): Promise<CallConfig> {
    const companyId = getActiveCompanyId(companyIdOverride);
    const settings = await getCompanySettingMap(companyId);
    const cfg = sanitizeCallConfig(settings.call_config);
    const extraServers: CallIceServer[] = [];

    if (!hasTurnEntry(cfg.iceServers)) {
      const cfTokenId =
        cfg.cloudflareTurnTokenId || String((config as any).calls?.cloudflareTurnTokenId || '').trim();
      const cfApiToken =
        cfg.cloudflareTurnApiToken || String((config as any).calls?.cloudflareTurnApiToken || '').trim();
      if (cfTokenId && cfApiToken) {
        const cfServers = await fetchCloudflareTurnServers(cfTokenId, cfApiToken);
        extraServers.push(...cfServers);
      }
      const envTurns = getEnvTurnServers();
      extraServers.push(...envTurns);
    }

    if (extraServers.length > 0) {
      return {
        ...cfg,
        iceServers: [...cfg.iceServers, ...extraServers],
      };
    }
    return cfg;
  }

  public async saveCallConfig(raw: unknown, companyIdOverride?: string): Promise<CallConfig> {
    const companyId = getActiveCompanyId(companyIdOverride);
    const settings = await getCompanySettingMap(companyId);
    const prev = sanitizeCallConfig(settings.call_config);
    const sanitized = sanitizeCallConfig(raw);
    if (!sanitized.cloudflareTurnApiToken && prev.cloudflareTurnApiToken && sanitized.cloudflareTurnTokenId) {
      sanitized.cloudflareTurnApiToken = prev.cloudflareTurnApiToken;
    }
    await upsertCompanySetting('call_config', JSON.stringify(sanitized), companyId);
    return this.getCallConfig(companyId);
  }

  private async hydrateCallSession(row: typeof callSessions.$inferSelect) {
    const [contactRow] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.id, row.contactId))
      .limit(1);
    const [convRow] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, row.conversationId))
      .limit(1);
    const meta = parseMetaJson(row.metadataJson);
    const isGroup = Boolean(
      meta.isGroup || convRow?.isGroup || convRow?.externalThreadId?.toLowerCase().endsWith('@g.us')
    );
    const contactName =
      (isGroup ? convRow?.channelDisplayName : null) ||
      contactRow?.namaLengkap ||
      convRow?.channelDisplayName ||
      convRow?.pushName ||
      contactRow?.nomorWhatsapp ||
      'Pelanggan';

    return {
      id: row.id,
      companyId: row.companyId,
      conversationId: row.conversationId,
      contactId: row.contactId,
      contactName,
      contactPhone: contactRow?.nomorWhatsapp || null,
      contactAvatarUrl: contactRow?.profilePictureUrl || null,
      channel: row.channel,
      channelLabel: CHANNEL_LABELS[row.channel] || row.channel,
      channelAccountId: row.channelAccountId,
      wahaSession: row.wahaSession,
      isGroup,
      participants: callSignalHub.getParticipants(row.id),
      provider: row.provider as CallProvider,
      mediaType: row.mediaType as CallMediaType,
      direction: row.direction as CallDirection,
      status: row.status as CallStatus,
      externalCallId: row.externalCallId,
      guestToken: row.guestToken,
      guestUrl: meta.guestUrl || null,
      guestTokenExpiresAt: row.guestTokenExpiresAt ? row.guestTokenExpiresAt.toISOString() : null,
      assignedAgentId: row.assignedAgentId,
      assignedAgentName: row.assignedAgentName,
      recordingUrl: meta.recordingUrl || null,
      recordingMimeType: meta.recordingMimeType || null,
      recordingMediaKind: meta.recordingMediaKind || null,
      recordingDurationSec:
        typeof meta.recordingDurationSec === 'number' ? meta.recordingDurationSec : null,
      recordingFileName: meta.recordingFileName || null,
      remoteSdpOffer: row.remoteSdpOffer || null,
      startedAt: row.startedAt.toISOString(),
      answeredAt: row.answeredAt ? row.answeredAt.toISOString() : null,
      endedAt: row.endedAt ? row.endedAt.toISOString() : null,
      durationSec: row.durationSec,
      endReason: row.endReason,
    };
  }

  private async upsertCallChatMessage(params: {
    sessionRow: typeof callSessions.$inferSelect;
    guestUrl?: string | null;
    extraMeta?: Record<string, any>;
  }): Promise<string> {
    const row = params.sessionRow;
    const body = buildCallSummaryBody({
      mediaType: row.mediaType as CallMediaType,
      direction: row.direction as CallDirection,
      status: row.status as CallStatus,
      durationSec: row.durationSec,
      provider: row.provider as CallProvider,
    });

    const storedSessionMeta = parseMetaJson(row.metadataJson);
    const metaObj = {
      kind: 'CALL',
      callId: row.id,
      provider: row.provider,
      mediaType: row.mediaType,
      direction: row.direction,
      status: row.status,
      durationSec: row.durationSec,
      channel: row.channel,
      channelLabel: CHANNEL_LABELS[row.channel] || row.channel,
      agentName: row.assignedAgentName || null,
      guestUrl: params.guestUrl || storedSessionMeta.guestUrl || null,
      endReason: row.endReason || null,
      ...(storedSessionMeta.recordingUrl
        ? {
            recordingUrl: storedSessionMeta.recordingUrl,
            recordingMimeType: storedSessionMeta.recordingMimeType || null,
            recordingMediaKind: storedSessionMeta.recordingMediaKind || null,
            recordingDurationSec: storedSessionMeta.recordingDurationSec ?? null,
            recordingFileName: storedSessionMeta.recordingFileName || null,
            recordedByAgentName: storedSessionMeta.recordedByAgentName || null,
          }
        : {}),
      ...(params.extraMeta || {}),
    };

    const now = new Date();
    if (row.chatMessageId) {
      await db
        .update(chatMessages)
        .set({
          body,
          metadataJson: JSON.stringify(metaObj),
          status: row.status === 'FAILED' ? 'FAILED' : 'DELIVERED',
        })
        .where(eq(chatMessages.id, row.chatMessageId));

      await db
        .update(conversations)
        .set({ lastMessage: body, lastMessageAt: now, updatedAt: now })
        .where(eq(conversations.id, row.conversationId));

      liveEvents.emitForCompany(row.companyId, 'conversations:update', {
        conversationId: row.conversationId,
        channel: row.channel,
      });
      return row.chatMessageId;
    }

    const msgId = crypto.randomUUID();
    await db.insert(chatMessages).values({
      id: msgId,
      companyId: row.companyId,
      conversationId: row.conversationId,
      contactId: row.contactId,
      direction: row.direction === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
      messageType: 'CALL',
      channel: row.channel,
      wahaSession: row.wahaSession || null,
      senderName: row.assignedAgentName || (row.direction === 'INBOUND' ? null : 'CS'),
      body,
      metadataJson: JSON.stringify(metaObj),
      status: 'DELIVERED',
      ackStatus: 2,
      createdAt: now,
    });

    await db
      .update(callSessions)
      .set({ chatMessageId: msgId, updatedAt: now })
      .where(eq(callSessions.id, row.id));

    await db
      .update(conversations)
      .set({ lastMessage: body, lastMessageAt: now, updatedAt: now })
      .where(eq(conversations.id, row.conversationId));

    liveEvents.emitForCompany(row.companyId, 'conversations:update', {
      conversationId: row.conversationId,
      channel: row.channel,
    });
    return msgId;
  }

  public async getConversationCapabilities(conversationId: string, companyIdOverride?: string) {
    const companyId = getActiveCompanyId(companyIdOverride);
    const [conv] = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.companyId, companyId)))
      .limit(1);

    if (!conv) {
      const err: any = new Error('Percakapan tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }

    const callConfig = await this.getCallConfig(companyId);
    let permRow: typeof callPermissions.$inferSelect | undefined;
    if (conv.channel === 'WHATSAPP_CLOUD' && conv.channelAccountId) {
      const rows = await db
        .select()
        .from(callPermissions)
        .where(
          and(
            eq(callPermissions.companyId, companyId),
            eq(callPermissions.channelAccountId, conv.channelAccountId),
            eq(callPermissions.contactId, conv.contactId)
          )
        )
        .limit(1);
      permRow = rows[0];
    }

    const capabilities = resolveChannelCallCapabilities({
      channel: conv.channel,
      isGroup: conv.isGroup || Boolean(conv.externalThreadId?.toLowerCase().endsWith('@g.us')),
      callConfig,
      metaPermissionStatus: permRow?.status || null,
      metaPermissionExpiresAt: permRow?.expiresAt || null,
    });

    const activeRows = await db
      .select()
      .from(callSessions)
      .where(
        and(
          eq(callSessions.companyId, companyId),
          eq(callSessions.conversationId, conversationId),
          inArray(callSessions.status, ['INITIATED', 'RINGING', 'ACTIVE'])
        )
      )
      .orderBy(desc(callSessions.startedAt))
      .limit(1);

    const activeCall = activeRows[0] ? await this.hydrateCallSession(activeRows[0]) : null;
    return {
      capabilities,
      iceServers: callConfig.iceServers,
      activeCall,
    };
  }

  public async listActiveCalls(companyIdOverride?: string) {
    const companyId = getActiveCompanyId(companyIdOverride);
    const nowMs = Date.now();
    const rows = await db
      .select()
      .from(callSessions)
      .where(
        and(
          eq(callSessions.companyId, companyId),
          inArray(callSessions.status, ['INITIATED', 'RINGING', 'ACTIVE'])
        )
      )
      .orderBy(desc(callSessions.startedAt))
      .limit(20);

    const activeRows = rows.filter((r) => {
      if (r.provider === 'WEBRTC_ROOM') {
        if (r.status !== 'ACTIVE' && r.guestTokenExpiresAt && r.guestTokenExpiresAt.getTime() < nowMs) {
          return false;
        }
        return true;
      }
      if (r.status !== 'ACTIVE' && nowMs - r.startedAt.getTime() > 3 * 60_000) {
        return false;
      }
      return true;
    });

    return Promise.all(activeRows.map((r) => this.hydrateCallSession(r)));
  }

  public async rejoinAgentCall(params: {
    callId: string;
    companyId?: string;
    agentId?: string | null;
    agentName?: string | null;
    participantId?: string | null;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);

    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const callConfig = await this.getCallConfig(companyId);
    const isTerminal =
      row.status === 'ENDED' ||
      row.status === 'REJECTED' ||
      row.status === 'MISSED' ||
      row.status === 'FAILED' ||
      (row.provider === 'WEBRTC_ROOM' &&
        row.status !== 'ACTIVE' &&
        row.guestTokenExpiresAt &&
        row.guestTokenExpiresAt.getTime() < Date.now());

    const hydrated = await this.hydrateCallSession(row);
    if (isTerminal) {
      return {
        expired: true,
        call: hydrated,
        iceServers: callConfig.iceServers,
        bufferedSignals: [] as CallSignalPayload[],
        participants: [] as CallParticipantInfo[],
      };
    }

    const agentPid = String(params.participantId || 'agent').trim() || 'agent';
    let bufferedSignals: CallSignalPayload[] = [];
    if (row.provider === 'WEBRTC_ROOM') {
      if (hydrated.isGroup) {
        const nowIso = new Date().toISOString();
        const agentParticipant: CallParticipantInfo = {
          participantId: agentPid,
          role: 'agent',
          displayName: params.agentName || row.assignedAgentName || 'CS',
          joinedAt: nowIso,
          videoEnabled: row.mediaType === 'VIDEO',
        };
        const participants = callSignalHub.upsertParticipant(row.id, agentParticipant);
        callSignalHub.clearRoomForRejoin(row.id, agentPid);
        callSignalHub.emitToGuestOnly(row.id, {
          kind: 'rejoin',
          mediaType: row.mediaType as CallMediaType,
          from: 'agent',
          fromParticipantId: agentPid,
          fromDisplayName: agentParticipant.displayName,
          participant: agentParticipant,
          participants,
          sentAt: nowIso,
        });
      } else if (row.status === 'ACTIVE') {
        // Clear dead pre-refresh SDP/ICE signals and ask the connected guest to send a fresh offer
        callSignalHub.clearRoomForRejoin(row.id);
        callSignalHub.emitToGuestOnly(row.id, {
          kind: 'rejoin',
          mediaType: row.mediaType as CallMediaType,
          from: 'agent',
          sentAt: new Date().toISOString(),
        });
      } else {
        bufferedSignals = callSignalHub.getBufferedForAgent(row.id);
      }
    }

    const refreshed = await this.hydrateCallSession(row);
    return {
      expired: false,
      call: refreshed,
      iceServers: callConfig.iceServers,
      bufferedSignals,
      participants: callSignalHub.getParticipants(row.id),
    };
  }

  public async listCallHistory(params: {
    companyId?: string;
    conversationId?: string;
    limit?: number;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const limit = Math.max(1, Math.min(100, params.limit || 30));
    const whereClause = params.conversationId
      ? and(
          eq(callSessions.companyId, companyId),
          eq(callSessions.conversationId, params.conversationId)
        )
      : eq(callSessions.companyId, companyId);

    const rows = await db
      .select()
      .from(callSessions)
      .where(whereClause)
      .orderBy(desc(callSessions.startedAt))
      .limit(limit);
    return Promise.all(rows.map((r) => this.hydrateCallSession(r)));
  }

  private async resolveMetaAccountAndPhone(
    conv: typeof conversations.$inferSelect,
    contact: typeof contacts.$inferSelect
  ) {
    if (!conv.channelAccountId) {
      const err: any = new Error('Akun WhatsApp Official belum tertaut pada percakapan ini.');
      err.statusCode = 400;
      throw err;
    }
    const [account] = await db
      .select()
      .from(channelAccounts)
      .where(eq(channelAccounts.id, conv.channelAccountId))
      .limit(1);
    if (!account || !account.isActive || !account.accessToken) {
      const err: any = new Error('Akun WhatsApp Official tidak aktif atau access token belum dikonfigurasi.');
      err.statusCode = 400;
      throw err;
    }
    const [identity] = await db
      .select()
      .from(contactIdentities)
      .where(
        and(
          eq(contactIdentities.contactId, contact.id),
          eq(contactIdentities.channel, 'WHATSAPP_CLOUD')
        )
      )
      .limit(1);
    const toPhone = String(identity?.externalId || contact.nomorWhatsapp || '').replace(/\D/g, '');
    if (!toPhone) {
      const err: any = new Error('Nomor WhatsApp pelanggan tidak ditemukan.');
      err.statusCode = 400;
      throw err;
    }
    return { account, toPhone };
  }

  public async requestMetaCallPermission(params: {
    companyId?: string;
    conversationId: string;
    agentId?: string | null;
    agentName?: string | null;
    customMessage?: string;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [conv] = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, params.conversationId), eq(conversations.companyId, companyId)))
      .limit(1);
    if (!conv || conv.channel !== 'WHATSAPP_CLOUD') {
      const err: any = new Error('Permintaan izin telepon hanya berlaku untuk channel WhatsApp Official.');
      err.statusCode = 400;
      throw err;
    }
    const [contact] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.id, conv.contactId))
      .limit(1);
    if (!contact) {
      const err: any = new Error('Kontak tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const { account, toPhone } = await this.resolveMetaAccountAndPhone(conv, contact);
    const callConfig = await this.getCallConfig(companyId);
    const displayName = contact.namaPanggilan || contact.namaLengkap || 'Pelanggan';
    const bodyText =
      (params.customMessage || '').trim() ||
      renderCallTemplate(callConfig.metaPermissionTemplate, { nama: displayName });

    await postMetaGraph(account.accountId, account.accessToken!, 'messages', {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toPhone,
      type: 'interactive',
      interactive: {
        type: 'call_permission_request',
        action: { name: 'call_permission_request' },
        body: { text: bodyText },
      },
    });

    const now = new Date();
    const existing = await db
      .select()
      .from(callPermissions)
      .where(
        and(
          eq(callPermissions.companyId, companyId),
          eq(callPermissions.channelAccountId, account.id),
          eq(callPermissions.contactId, contact.id)
        )
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(callPermissions)
        .set({
          phone: toPhone,
          status: 'PENDING',
          requestedAt: now,
          updatedAt: now,
        })
        .where(eq(callPermissions.id, existing[0].id));
    } else {
      await db.insert(callPermissions).values({
        id: crypto.randomUUID(),
        companyId,
        channelAccountId: account.id,
        contactId: contact.id,
        phone: toPhone,
        status: 'PENDING',
        requestedAt: now,
        updatedAt: now,
      });
    }

    await db.insert(chatMessages).values({
      id: crypto.randomUUID(),
      companyId,
      conversationId: conv.id,
      contactId: contact.id,
      direction: 'OUTBOUND',
      messageType: 'TEXT',
      channel: conv.channel,
      senderName: params.agentName || 'CS',
      body: `[Permintaan Izin Telepon WhatsApp] ${bodyText}`,
      status: 'SENT',
      ackStatus: 1,
      createdAt: now,
    });

    liveEvents.emitForCompany(companyId, 'conversations:update', {
      conversationId: conv.id,
      channel: conv.channel,
    });
    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'permission_requested',
      conversationId: conv.id,
      status: 'PENDING',
    });

    return { status: 'PENDING', requestedAt: now.toISOString() };
  }

  public async startOutboundCall(params: {
    companyId?: string;
    conversationId: string;
    mediaType: CallMediaType;
    mode?: 'AUTO' | CallProvider;
    sdpOffer?: string;
    agentId?: string | null;
    agentName?: string | null;
    agentParticipantId?: string | null;
    publicBaseUrl?: string | null;
    clientBaseUrl?: string | null;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [conv] = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, params.conversationId), eq(conversations.companyId, companyId)))
      .limit(1);

    if (!conv) {
      const err: any = new Error('Percakapan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const [contact] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.id, conv.contactId))
      .limit(1);

    if (!contact) {
      const err: any = new Error('Kontak tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const callConfig = await this.getCallConfig(companyId);
    const { capabilities } = await this.getConversationCapabilities(conv.id, companyId);
    if (!capabilities.enabled) {
      const err: any = new Error(capabilities.disabledReason || 'Panggilan tidak tersedia pada percakapan ini.');
      err.statusCode = 400;
      throw err;
    }

    const mediaType: CallMediaType = params.mediaType === 'VIDEO' ? 'VIDEO' : 'VOICE';
    if (mediaType === 'VIDEO' && !capabilities.videoOutbound.supported) {
      const err: any = new Error('Fitur Video Call sedang dinonaktifkan di pengaturan CRM.');
      err.statusCode = 400;
      throw err;
    }

    const isGroupConv = Boolean(
      conv.isGroup || conv.externalThreadId?.toLowerCase().endsWith('@g.us')
    );
    const preferredMode = params.mode || 'AUTO';
    const useMetaNative =
      !isGroupConv &&
      conv.channel === 'WHATSAPP_CLOUD' &&
      mediaType === 'VOICE' &&
      (preferredMode === 'AUTO' || preferredMode === 'META_CLOUD');

    const now = new Date();
    const callId = crypto.randomUUID();

    if (useMetaNative) {
      if (capabilities.voiceOutbound.permissionStatus !== 'GRANTED') {
        const err: any = new Error(
          'Pelanggan belum menyetujui izin telepon WhatsApp Official. Kirim permintaan izin terlebih dahulu atau gunakan tautan panggilan web.'
        );
        err.statusCode = 409;
        err.code = 'CALL_PERMISSION_REQUIRED';
        err.permissionStatus = capabilities.voiceOutbound.permissionStatus;
        throw err;
      }

      const { account, toPhone } = await this.resolveMetaAccountAndPhone(conv, contact);
      let externalCallId: string | null = null;
      let status: CallStatus = 'INITIATED';

      if (params.sdpOffer && params.sdpOffer.trim()) {
        const metaRes = await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
          messaging_product: 'whatsapp',
          to: toPhone,
          action: 'connect',
          session: {
            sdp_type: 'offer',
            sdp: params.sdpOffer.trim(),
          },
        });
        externalCallId =
          String(metaRes?.calls?.[0]?.id || metaRes?.call_id || metaRes?.id || '').trim() || null;
        status = 'RINGING';
      }

      const [inserted] = await db
        .insert(callSessions)
        .values({
          id: callId,
          companyId,
          conversationId: conv.id,
          contactId: contact.id,
          channel: conv.channel,
          channelAccountId: conv.channelAccountId || null,
          wahaSession: conv.wahaSession || null,
          provider: 'META_CLOUD',
          mediaType: 'VOICE',
          direction: 'OUTBOUND',
          status,
          externalCallId,
          assignedAgentId: params.agentId || null,
          assignedAgentName: params.agentName || 'CS',
          startedAt: now,
          metadataJson: JSON.stringify({ toPhone }),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await this.upsertCallChatMessage({ sessionRow: inserted });
      const hydrated = await this.hydrateCallSession(inserted);

      liveEvents.emitForCompany(companyId, 'calls:update', {
        action: 'outbound_started',
        call: hydrated,
      });

      return {
        call: hydrated,
        iceServers: callConfig.iceServers,
      };
    }

    // WEBRTC_ROOM flow (WAHA Voice/Video, Meta Video, IG/FB/Telegram/Threads, or Meta fallback link)
    const guestToken = crypto.randomBytes(16).toString('base64url');
    const guestExpiresAt = new Date(now.getTime() + callConfig.guestLinkExpiryMinutes * 60_000);
    const baseUrl = await resolvePublicBaseUrlForCompany(
      companyId,
      params.publicBaseUrl,
      params.clientBaseUrl
    );
    const guestUrl = buildPublicCallUrl(baseUrl, guestToken);

    const displayName =
      (isGroupConv ? conv.channelDisplayName : contact.namaPanggilan) ||
      contact.namaLengkap ||
      conv.channelDisplayName ||
      'Pelanggan';
    const mediaLabel = mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara';
    const inviteText = renderCallTemplate(callConfig.outboundInviteTemplate, {
      nama: displayName,
      tipe_panggilan: mediaLabel,
      link_panggilan: guestUrl,
    });

    if (conv.channel === 'WHATSAPP') {
      const target = await resolveWhatsAppTarget(conv, contact);
      if (!target) {
        const err: any = new Error('Target nomor WhatsApp tidak ditemukan pada percakapan ini.');
        err.statusCode = 400;
        throw err;
      }
      const sendRes = await wahaService.sendTextMessage(
        target,
        inviteText,
        conv.wahaSession || undefined,
        { linkPreview: true }
      );
      if (!sendRes.success) {
        const err: any = new Error(sendRes.error || 'Gagal mengirim tautan panggilan lewat WAHA.');
        err.statusCode = 502;
        throw err;
      }
    } else {
      await sendOutboundChannelMessage({
        channel: conv.channel as OmnichannelType,
        channelAccountId: conv.channelAccountId,
        contactId: contact.id,
        externalThreadId: conv.externalThreadId,
        text: inviteText,
      });
    }

    const [inserted] = await db
      .insert(callSessions)
      .values({
        id: callId,
        companyId,
        conversationId: conv.id,
        contactId: contact.id,
        channel: conv.channel,
        channelAccountId: conv.channelAccountId || null,
        wahaSession: conv.wahaSession || null,
        provider: 'WEBRTC_ROOM',
        mediaType,
        direction: 'OUTBOUND',
        status: 'RINGING',
        guestToken,
        guestTokenExpiresAt: guestExpiresAt,
        assignedAgentId: params.agentId || null,
        assignedAgentName: params.agentName || 'CS',
        startedAt: now,
        metadataJson: JSON.stringify({ guestUrl, isGroup: isGroupConv }),
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (isGroupConv) {
      callSignalHub.upsertParticipant(callId, {
        participantId: String(params.agentParticipantId || 'agent').trim() || 'agent',
        role: 'agent',
        displayName: params.agentName || 'CS',
        joinedAt: now.toISOString(),
        videoEnabled: mediaType === 'VIDEO',
      });
    }

    await this.upsertCallChatMessage({ sessionRow: inserted, guestUrl });
    const hydrated = await this.hydrateCallSession(inserted);

    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'outbound_started',
      call: hydrated,
    });

    return {
      call: hydrated,
      iceServers: callConfig.iceServers,
    };
  }

  public async submitMetaOutboundSdpOffer(params: {
    callId: string;
    companyId?: string;
    sdpOffer: string;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);
    if (!row || row.provider !== 'META_CLOUD') {
      const err: any = new Error('Sesi panggilan Meta Cloud tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const [conv] = await db.select().from(conversations).where(eq(conversations.id, row.conversationId)).limit(1);
    const [contact] = await db.select().from(contacts).where(eq(contacts.id, row.contactId)).limit(1);
    if (!conv || !contact) {
      const err: any = new Error('Percakapan atau kontak panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const { account, toPhone } = await this.resolveMetaAccountAndPhone(conv, contact);
    const metaRes = await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
      messaging_product: 'whatsapp',
      to: toPhone,
      action: 'connect',
      session: {
        sdp_type: 'offer',
        sdp: params.sdpOffer.trim(),
      },
    });
    const externalCallId =
      String(metaRes?.calls?.[0]?.id || metaRes?.call_id || metaRes?.id || '').trim() || null;

    const [updated] = await db
      .update(callSessions)
      .set({
        externalCallId,
        status: 'RINGING',
        updatedAt: new Date(),
      })
      .where(eq(callSessions.id, row.id))
      .returning();

    const hydrated = await this.hydrateCallSession(updated);
    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'ringing',
      call: hydrated,
    });
    return hydrated;
  }

  public async acceptCall(params: {
    callId: string;
    companyId?: string;
    agentId?: string | null;
    agentName?: string | null;
    sdpAnswer?: string;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);
    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    if (row.status === 'ENDED' || row.status === 'REJECTED' || row.status === 'MISSED') {
      const err: any = new Error('Panggilan ini sudah berakhir.');
      err.statusCode = 409;
      throw err;
    }

    clearMetaRingTimer(row.id);

    if (row.provider === 'META_CLOUD' && row.externalCallId) {
      if (!params.sdpAnswer || !params.sdpAnswer.trim()) {
        const err: any = new Error('SDP Answer WebRTC wajib dikirim untuk mengangkat panggilan WhatsApp Official.');
        err.statusCode = 400;
        throw err;
      }
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, row.conversationId)).limit(1);
      const [contact] = await db.select().from(contacts).where(eq(contacts.id, row.contactId)).limit(1);
      if (conv && contact) {
        const { account } = await this.resolveMetaAccountAndPhone(conv, contact);
        const sdpAnswer = params.sdpAnswer.trim();
        await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
          messaging_product: 'whatsapp',
          call_id: row.externalCallId,
          action: 'pre_accept',
          session: { sdp_type: 'answer', sdp: sdpAnswer },
        });
        await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
          messaging_product: 'whatsapp',
          call_id: row.externalCallId,
          action: 'accept',
          session: { sdp_type: 'answer', sdp: sdpAnswer },
        });
      }
    }

    const now = new Date();
    const [updated] = await db
      .update(callSessions)
      .set({
        status: 'ACTIVE',
        assignedAgentId: params.agentId || row.assignedAgentId || null,
        assignedAgentName: params.agentName || row.assignedAgentName || 'CS',
        localSdpAnswer: params.sdpAnswer || row.localSdpAnswer || null,
        answeredAt: row.answeredAt || now,
        updatedAt: now,
      })
      .where(eq(callSessions.id, row.id))
      .returning();

    await this.upsertCallChatMessage({ sessionRow: updated });
    const hydrated = await this.hydrateCallSession(updated);
    const callConfig = await this.getCallConfig(companyId);

    callSignalHub.pushToGuest(row.id, {
      kind: 'status',
      status: 'ACTIVE',
      from: 'agent',
      sentAt: now.toISOString(),
    });

    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'accepted',
      call: hydrated,
      claimedByAgentId: params.agentId || null,
    });

    return {
      call: hydrated,
      iceServers: callConfig.iceServers,
      bufferedSignals: callSignalHub.getBufferedForAgent(row.id),
    };
  }

  public async rejectCall(params: {
    callId: string;
    companyId?: string;
    agentId?: string | null;
    agentName?: string | null;
    reason?: string;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);
    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    clearMetaRingTimer(row.id);

    if (row.provider === 'META_CLOUD' && row.externalCallId) {
      try {
        const [conv] = await db.select().from(conversations).where(eq(conversations.id, row.conversationId)).limit(1);
        const [contact] = await db.select().from(contacts).where(eq(contacts.id, row.contactId)).limit(1);
        if (conv && contact) {
          const { account } = await this.resolveMetaAccountAndPhone(conv, contact);
          await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
            messaging_product: 'whatsapp',
            call_id: row.externalCallId,
            action: 'reject',
          });
        }
      } catch (err: any) {
        console.warn('[CallService] Meta reject call warning:', err?.message);
      }
    }

    const now = new Date();
    const [updated] = await db
      .update(callSessions)
      .set({
        status: 'REJECTED',
        assignedAgentId: params.agentId || row.assignedAgentId || null,
        assignedAgentName: params.agentName || row.assignedAgentName || null,
        endedAt: now,
        endReason: params.reason || 'agent_rejected',
        updatedAt: now,
      })
      .where(eq(callSessions.id, row.id))
      .returning();

    await this.upsertCallChatMessage({ sessionRow: updated });
    const hydrated = await this.hydrateCallSession(updated);

    callSignalHub.pushToGuest(row.id, {
      kind: 'status',
      status: 'REJECTED',
      from: 'agent',
      sentAt: now.toISOString(),
    });
    callSignalHub.clear(row.id);

    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'rejected',
      call: hydrated,
    });
    return hydrated;
  }

  public async endCall(params: {
    callId: string;
    companyId?: string;
    reason?: string;
    from?: 'agent' | 'guest' | 'meta' | 'system';
  }) {
    const companyId = params.companyId
      ? params.companyId
      : getActiveCompanyId();
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);
    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    clearMetaRingTimer(row.id);

    if (row.status === 'ENDED' || row.status === 'REJECTED' || row.status === 'MISSED') {
      return this.hydrateCallSession(row);
    }

    if (row.provider === 'META_CLOUD' && row.externalCallId && params.from !== 'meta') {
      try {
        const [conv] = await db.select().from(conversations).where(eq(conversations.id, row.conversationId)).limit(1);
        const [contact] = await db.select().from(contacts).where(eq(contacts.id, row.contactId)).limit(1);
        if (conv && contact) {
          const { account } = await this.resolveMetaAccountAndPhone(conv, contact);
          await postMetaGraph(account.accountId, account.accessToken!, 'calls', {
            messaging_product: 'whatsapp',
            call_id: row.externalCallId,
            action: 'terminate',
          });
        }
      } catch (err: any) {
        console.warn('[CallService] Meta terminate call warning:', err?.message);
      }
    }

    const now = new Date();
    const durationSec = row.answeredAt
      ? Math.max(0, Math.round((now.getTime() - row.answeredAt.getTime()) / 1000))
      : 0;
    const finalStatus: CallStatus =
      params.reason === 'timeout'
        ? 'MISSED'
        : row.answeredAt
        ? 'ENDED'
        : row.direction === 'INBOUND'
        ? 'MISSED'
        : 'ENDED';

    const [updated] = await db
      .update(callSessions)
      .set({
        status: finalStatus,
        endedAt: now,
        durationSec,
        endReason: params.reason || (params.from === 'guest' ? 'caller_hangup' : 'completed'),
        updatedAt: now,
      })
      .where(eq(callSessions.id, row.id))
      .returning();

    await this.upsertCallChatMessage({ sessionRow: updated });
    const hydrated = await this.hydrateCallSession(updated);

    callSignalHub.pushToGuest(row.id, {
      kind: 'status',
      status: finalStatus,
      from: params.from || 'agent',
      sentAt: now.toISOString(),
    });
    callSignalHub.clear(row.id);

    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'ended',
      call: hydrated,
    });
    if (finalStatus === 'ENDED' && Boolean(row.answeredAt)) {
      this.maybeSendNativeCallFeedbackLink(updated);
    }
    return hydrated;
  }

  private maybeSendNativeCallFeedbackLink(sessionRow: typeof callSessions.$inferSelect) {
    // Web calls (WEBRTC_ROOM) display feedback directly on the /call page; only native WhatsApp calls need a chat link.
    if (sessionRow.provider !== 'META_CLOUD' || sessionRow.status !== 'ENDED' || !sessionRow.answeredAt) {
      return;
    }

    const dispatch = async () => {
      try {
        const callConfig = await this.getCallConfig(sessionRow.companyId);
        if (!callConfig.autoSendCsatOnCallEnd) return;

        const [freshCall] = await db
          .select({
            feedbackRating: callSessions.feedbackRating,
            guestToken: callSessions.guestToken,
            guestTokenExpiresAt: callSessions.guestTokenExpiresAt,
          })
          .from(callSessions)
          .where(eq(callSessions.id, sessionRow.id))
          .limit(1);
        if (freshCall?.feedbackRating !== null && freshCall?.feedbackRating !== undefined) {
          return;
        }

        const [conv] = await db
          .select()
          .from(conversations)
          .where(eq(conversations.id, sessionRow.conversationId))
          .limit(1);
        const [contact] = await db
          .select()
          .from(contacts)
          .where(eq(contacts.id, sessionRow.contactId))
          .limit(1);
        if (!conv || !contact) return;

        if (
          isCallExcludedFromMetrics({
            convExclude: conv.excludeFromMetrics,
            convIsGroup: conv.isGroup,
            convExternalThreadId: conv.externalThreadId,
            contactExclude: contact.excludeFromMetrics,
          })
        ) {
          return;
        }

        const now = new Date();
        let token = freshCall?.guestToken?.trim() || '';
        const needsToken =
          !token ||
          !freshCall?.guestTokenExpiresAt ||
          freshCall.guestTokenExpiresAt.getTime() < now.getTime();
        if (needsToken) {
          token = token || crypto.randomBytes(18).toString('hex');
          const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          await db
            .update(callSessions)
            .set({
              guestToken: token,
              guestTokenExpiresAt: expiresAt,
              updatedAt: now,
            })
            .where(eq(callSessions.id, sessionRow.id));
        }

        const callFeedbackUrl = buildPublicCallUrl(
          callConfig.publicBaseUrl || config.frontendUrl,
          token
        );
        const nama = contact.namaPanggilan || contact.namaLengkap || 'Pelanggan';
        const messageText = `Terima kasih sudah terhubung bersama tim kami, ${nama}. Mohon luangkan waktu sejenak untuk menilai kualitas panggilan Anda melalui tautan berikut:\n${callFeedbackUrl}`;

        const out = await sendOutboundChannelMessage({
          channel: (conv.channel || 'WHATSAPP_CLOUD') as OmnichannelType,
          channelAccountId: conv.channelAccountId,
          contactId: conv.contactId,
          externalThreadId: conv.externalThreadId,
          text: messageText,
        });

        await db.insert(chatMessages).values({
          id: crypto.randomUUID(),
          companyId: sessionRow.companyId,
          conversationId: conv.id,
          contactId: conv.contactId,
          direction: 'OUTBOUND',
          messageType: 'TEXT',
          channel: (conv.channel || 'WHATSAPP_CLOUD').toUpperCase(),
          wahaSession: conv.wahaSession || null,
          body: messageText,
          metadataJson: JSON.stringify({
            sentVia: 'CRM',
            actorName: 'Sistem Panggilan',
            callFeedbackSessionId: sessionRow.id,
          }),
          wahaMessageId: out.externalMessageId || null,
          status: 'SENT',
          createdAt: now,
        });
      } catch (err) {
        console.warn('[call] auto-send native call feedback link failed:', (err as Error)?.message || err);
      }
    };

    void dispatch();
  }

  public async handleWahaInboundCall(params: {
    companyId: string;
    session: string;
    callId: string;
    from: string;
    isVideo?: boolean;
    publicBaseUrl?: string | null;
  }) {
    const callConfig = await this.getCallConfig(params.companyId);
    if (!callConfig.enabled) {
      return { handled: false, reason: 'calls_disabled' };
    }

    const cleanFrom = String(params.from || '').trim();
    const cleanCallId = String(params.callId || '').trim();
    if (!cleanFrom) return { handled: false, reason: 'empty_sender' };

    if (callConfig.wahaAutoRejectInbound && cleanCallId) {
      await wahaService.rejectCall(cleanFrom, cleanCallId, params.session, params.companyId);
    }

    const allowedByCooldown = checkAndTouchWahaInboundCooldown(
      params.companyId,
      params.session,
      cleanFrom
    );
    if (!allowedByCooldown) {
      return { handled: true, skippedReply: true, reason: 'cooldown' };
    }

    // Resolve contact & conversation
    const rawUser = fromWahaChatId(cleanFrom);
    const cleanDigits = normalizePhoneNumber(rawUser);

    let contactRow: typeof contacts.$inferSelect | undefined;
    if (cleanDigits) {
      const found = await db
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.companyId, params.companyId),
            eq(contacts.nomorWhatsapp, cleanDigits)
          )
        )
        .limit(1);
      contactRow = found[0];
    }

    if (!contactRow) {
      const idRows = await db
        .select()
        .from(contactIdentities)
        .where(
          and(
            eq(contactIdentities.companyId, params.companyId),
            eq(contactIdentities.channel, 'WHATSAPP'),
            or(
              eq(contactIdentities.externalId, cleanFrom),
              ...(cleanDigits ? [eq(contactIdentities.externalId, cleanDigits)] : [])
            )
          )
        )
        .limit(1);
      if (idRows[0]) {
        const cRows = await db
          .select()
          .from(contacts)
          .where(eq(contacts.id, idRows[0].contactId))
          .limit(1);
        contactRow = cRows[0];
      }
    }

    const now = new Date();
    if (!contactRow) {
      const newContactId = crypto.randomUUID();
      const [created] = await db
        .insert(contacts)
        .values({
          id: newContactId,
          companyId: params.companyId,
          namaLengkap: cleanDigits ? `+${cleanDigits}` : rawUser || 'Pelanggan WhatsApp',
          nomorWhatsapp: cleanDigits || null,
          tags: 'Inbound Call',
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      contactRow = created;
    }

    const convRows = await db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.companyId, params.companyId),
          eq(conversations.contactId, contactRow.id),
          eq(conversations.channel, 'WHATSAPP')
        )
      )
      .orderBy(desc(conversations.updatedAt))
      .limit(5);

    let convRow =
      convRows.find(
        (c) =>
          !c.isGroup &&
          (!c.wahaSession || c.wahaSession.toLowerCase() === params.session.toLowerCase())
      ) || convRows.find((c) => !c.isGroup);

    if (!convRow) {
      const [createdConv] = await db
        .insert(conversations)
        .values({
          id: crypto.randomUUID(),
          companyId: params.companyId,
          contactId: contactRow.id,
          channel: 'WHATSAPP',
          wahaSession: params.session,
          externalThreadId: cleanFrom,
          status: 'OPEN',
          lastMessage: params.isVideo ? 'Video Call Masuk' : 'Panggilan Suara Masuk',
          lastMessageAt: now,
          firstInboundAt: now,
          lastInboundAt: now,
          sessionStartedAt: now,
          unreadCount: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      convRow = createdConv;
    }

    const mediaType: CallMediaType =
      params.isVideo && callConfig.allowVideoCall ? 'VIDEO' : 'VOICE';
    const guestToken = crypto.randomBytes(16).toString('base64url');
    const guestExpiresAt = new Date(now.getTime() + callConfig.guestLinkExpiryMinutes * 60_000);
    const baseUrl = await resolvePublicBaseUrlForCompany(params.companyId, params.publicBaseUrl);
    const guestUrl = buildPublicCallUrl(baseUrl, guestToken);

    const displayName = contactRow.namaPanggilan || contactRow.namaLengkap || 'Pelanggan';
    const mediaLabel = mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara';
    const replyText = renderCallTemplate(callConfig.wahaInboundReplyTemplate, {
      nama: displayName,
      tipe_panggilan: mediaLabel,
      link_panggilan: guestUrl,
    });

    const target = cleanFrom;
    await wahaService.sendTextMessage(target, replyText, params.session, { linkPreview: true });

    const [inserted] = await db
      .insert(callSessions)
      .values({
        id: crypto.randomUUID(),
        companyId: params.companyId,
        conversationId: convRow.id,
        contactId: contactRow.id,
        channel: 'WHATSAPP',
        wahaSession: params.session,
        provider: 'WEBRTC_ROOM',
        mediaType,
        direction: 'INBOUND',
        status: 'RINGING',
        externalCallId: cleanCallId || null,
        guestToken,
        guestTokenExpiresAt: guestExpiresAt,
        startedAt: now,
        metadataJson: JSON.stringify({ guestUrl, wahaFrom: cleanFrom }),
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await this.upsertCallChatMessage({ sessionRow: inserted, guestUrl });
    const hydrated = await this.hydrateCallSession(inserted);

    liveEvents.emitForCompany(params.companyId, 'calls:update', {
      action: 'waha_inbound_redirected',
      call: hydrated,
    });

    return { handled: true, call: hydrated };
  }

  public async handleMetaWebhookCalls(params: {
    companyId: string;
    channelAccount: typeof channelAccounts.$inferSelect;
    value: any;
  }) {
    const callConfig = await this.getCallConfig(params.companyId);

    // 1. Handle Call Permission Replies (if present in messages)
    const permReplies = extractMetaPermissionReplies(params.value);
    for (const perm of permReplies) {
      const cleanPhone = perm.fromPhone;
      const now = new Date();
      const expiresAt =
        perm.response === 'GRANTED'
          ? perm.expirationTimestamp
            ? new Date(perm.expirationTimestamp * 1000)
            : new Date(now.getTime() + 7 * 24 * 60 * 60_000)
          : null;

      const existingRows = await db
        .select()
        .from(callPermissions)
        .where(
          and(
            eq(callPermissions.companyId, params.companyId),
            eq(callPermissions.channelAccountId, params.channelAccount.id),
            eq(callPermissions.phone, cleanPhone)
          )
        )
        .limit(1);

      if (existingRows[0]) {
        await db
          .update(callPermissions)
          .set({
            status: perm.response,
            grantedAt: perm.response === 'GRANTED' ? now : null,
            expiresAt,
            updatedAt: now,
          })
          .where(eq(callPermissions.id, existingRows[0].id));
      } else {
        const contactRows = await db
          .select()
          .from(contacts)
          .where(
            and(
              eq(contacts.companyId, params.companyId),
              eq(contacts.nomorWhatsapp, cleanPhone)
            )
          )
          .limit(1);
        if (contactRows[0]) {
          await db.insert(callPermissions).values({
            id: crypto.randomUUID(),
            companyId: params.companyId,
            channelAccountId: params.channelAccount.id,
            contactId: contactRows[0].id,
            phone: cleanPhone,
            status: perm.response,
            requestedAt: now,
            grantedAt: perm.response === 'GRANTED' ? now : null,
            expiresAt,
            updatedAt: now,
          });
        }
      }

      liveEvents.emitForCompany(params.companyId, 'calls:update', {
        action: 'permission_updated',
        phone: cleanPhone,
        status: perm.response,
      });
    }

    // 2. Handle Call Signaling Events (connect / terminate)
    const callEvents = extractMetaWebhookCallEvents(params.value);
    const waContacts: any[] = Array.isArray(params.value?.contacts) ? params.value.contacts : [];

    for (const ev of callEvents) {
      if (ev.event === 'terminate') {
        const existing = await db
          .select()
          .from(callSessions)
          .where(
            and(
              eq(callSessions.companyId, params.companyId),
              eq(callSessions.externalCallId, ev.callId)
            )
          )
          .limit(1);
        if (existing[0]) {
          await this.endCall({
            callId: existing[0].id,
            companyId: params.companyId,
            from: 'meta',
            reason: ev.status ? ev.status.toLowerCase() : 'meta_terminated',
          });
        }
        continue;
      }

      if (ev.event === 'connect') {
        // Check if this is an answer to an outbound Meta call initiated by CS
        const existingOutbound = await db
          .select()
          .from(callSessions)
          .where(
            and(
              eq(callSessions.companyId, params.companyId),
              eq(callSessions.externalCallId, ev.callId),
              eq(callSessions.direction, 'OUTBOUND')
            )
          )
          .limit(1);

        if (existingOutbound[0]) {
          const now = new Date();
          const [updated] = await db
            .update(callSessions)
            .set({
              status: 'ACTIVE',
              answeredAt: existingOutbound[0].answeredAt || now,
              updatedAt: now,
            })
            .where(eq(callSessions.id, existingOutbound[0].id))
            .returning();

          if (ev.sdp) {
            callSignalHub.pushToAgent(updated.id, params.companyId, {
              kind: 'answer',
              sdp: ev.sdp,
              from: 'meta',
              sentAt: now.toISOString(),
            });
          }
          await this.upsertCallChatMessage({ sessionRow: updated });
          const hydrated = await this.hydrateCallSession(updated);
          liveEvents.emitForCompany(params.companyId, 'calls:update', {
            action: 'outbound_answered',
            call: hydrated,
          });
          continue;
        }

        // Otherwise: New INBOUND native WhatsApp call from customer
        if (!callConfig.enabled) {
          if (params.channelAccount.accessToken) {
            void postMetaGraph(
              params.channelAccount.accountId,
              params.channelAccount.accessToken,
              'calls',
              {
                messaging_product: 'whatsapp',
                call_id: ev.callId,
                action: 'reject',
              }
            ).catch(() => {});
          }
          continue;
        }

        const callerPhone = String(ev.from || '').replace(/\D/g, '');
        if (!callerPhone) continue;

        const profileName =
          waContacts.find((c) => String(c.wa_id || '').replace(/\D/g, '') === callerPhone)?.profile
            ?.name || null;

        const now = new Date();
        let contactRow = (
          await db
            .select()
            .from(contacts)
            .where(
              and(
                eq(contacts.companyId, params.companyId),
                eq(contacts.nomorWhatsapp, callerPhone)
              )
            )
            .limit(1)
        )[0];

        if (!contactRow) {
          const [created] = await db
            .insert(contacts)
            .values({
              id: crypto.randomUUID(),
              companyId: params.companyId,
              namaLengkap: profileName || `+${callerPhone}`,
              namaPanggilan: profileName || null,
              nomorWhatsapp: callerPhone,
              tags: 'Inbound WHATSAPP_CLOUD',
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          contactRow = created;

          await db.insert(contactIdentities).values({
            id: crypto.randomUUID(),
            companyId: params.companyId,
            contactId: contactRow.id,
            channel: 'WHATSAPP_CLOUD',
            externalId: callerPhone,
            handle: `+${callerPhone}`,
            createdAt: now,
          });
        }

        let convRow = (
          await db
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.companyId, params.companyId),
                eq(conversations.contactId, contactRow.id),
                eq(conversations.channel, 'WHATSAPP_CLOUD'),
                eq(conversations.channelAccountId, params.channelAccount.id)
              )
            )
            .limit(1)
        )[0];

        if (!convRow) {
          const [createdConv] = await db
            .insert(conversations)
            .values({
              id: crypto.randomUUID(),
              companyId: params.companyId,
              contactId: contactRow.id,
              channel: 'WHATSAPP_CLOUD',
              channelAccountId: params.channelAccount.id,
              pushName: profileName,
              status: 'OPEN',
              lastMessage: 'Panggilan Suara Masuk',
              lastMessageAt: now,
              firstInboundAt: now,
              lastInboundAt: now,
              sessionStartedAt: now,
              unreadCount: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          convRow = createdConv;
        }

        const sessionId = crypto.randomUUID();
        const [inserted] = await db
          .insert(callSessions)
          .values({
            id: sessionId,
            companyId: params.companyId,
            conversationId: convRow.id,
            contactId: contactRow.id,
            channel: 'WHATSAPP_CLOUD',
            channelAccountId: params.channelAccount.id,
            provider: 'META_CLOUD',
            mediaType: 'VOICE',
            direction: 'INBOUND',
            status: 'RINGING',
            externalCallId: ev.callId,
            remoteSdpOffer: ev.sdp || null,
            startedAt: now,
            metadataJson: JSON.stringify({ from: callerPhone }),
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await this.upsertCallChatMessage({ sessionRow: inserted });
        const hydrated = await this.hydrateCallSession(inserted);

        liveEvents.emitForCompany(params.companyId, 'calls:incoming', {
          call: hydrated,
          iceServers: callConfig.iceServers,
        });

        // Auto-miss timer respecting Meta's ~20s SDP timeout window
        clearMetaRingTimer(sessionId);
        const timer = setTimeout(() => {
          metaRingTimers.delete(sessionId);
          void this.endCall({
            callId: sessionId,
            companyId: params.companyId,
            from: 'system',
            reason: 'timeout',
          }).catch(() => {});
        }, callConfig.metaRingTimeoutSeconds * 1000);
        metaRingTimers.set(sessionId, timer);
      }
    }
  }

  public async getPublicCallByToken(token: string) {
    const clean = String(token || '').trim();
    if (!clean) {
      const err: any = new Error('Tautan panggilan tidak valid.');
      err.statusCode = 400;
      throw err;
    }

    const [row] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);

    if (!row) {
      const err: any = new Error('Ruang panggilan tidak ditemukan atau tautan sudah tidak berlaku.');
      err.statusCode = 404;
      throw err;
    }

    const isExpired =
      row.guestTokenExpiresAt &&
      row.guestTokenExpiresAt.getTime() < Date.now() &&
      row.status !== 'ACTIVE';

    const [companyRow] = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, row.companyId))
      .limit(1);

    const [convRow] = await db
      .select({
        channel: conversations.channel,
        channelDisplayName: conversations.channelDisplayName,
        wahaSession: conversations.wahaSession,
        labels: conversations.labels,
        excludeFromMetrics: conversations.excludeFromMetrics,
        isGroup: conversations.isGroup,
        externalThreadId: conversations.externalThreadId,
      })
      .from(conversations)
      .where(eq(conversations.id, row.conversationId))
      .limit(1);

    const [contactRow] = await db
      .select({
        namaLengkap: contacts.namaLengkap,
        namaPanggilan: contacts.namaPanggilan,
        excludeFromMetrics: contacts.excludeFromMetrics,
      })
      .from(contacts)
      .where(eq(contacts.id, row.contactId))
      .limit(1);

    const meta = parseMetaJson(row.metadataJson);
    const isGroup = Boolean(
      meta.isGroup || convRow?.isGroup || convRow?.externalThreadId?.toLowerCase().endsWith('@g.us')
    );
    const participants = callSignalHub.getParticipants(row.id);

    const settings = await getCompanySettingMap(row.companyId);
    const callConfig = await this.getCallConfig(row.companyId);
    const contactDisplayName =
      (isGroup ? convRow?.channelDisplayName : contactRow?.namaPanggilan) ||
      contactRow?.namaLengkap ||
      convRow?.channelDisplayName ||
      'Pelanggan';

    let profileBrandName = '';
    if (convRow && settings.csat_survey_config) {
      const surveyConfig = parseCsatSurveyConfig(settings.csat_survey_config);
      const matchedProfile = resolveCsatProfileForConversation(surveyConfig, convRow);
      const candidate = String(matchedProfile?.texts?.brandName || '').trim();
      if (
        candidate &&
        candidate.toLowerCase() !== 'survei kepuasan' &&
        candidate.toLowerCase() !== 'layanan pelanggan'
      ) {
        profileBrandName = candidate;
      }
    }

    const effectiveBrandName =
      callConfig.brandName ||
      profileBrandName ||
      companyRow?.name?.trim() ||
      'Layanan Pelanggan';

    return {
      id: row.id,
      brandName: effectiveBrandName,
      agentName: row.assignedAgentName || 'Tim Layanan Pelanggan',
      contactName: contactDisplayName,
      isGroup,
      participantCount: participants.length,
      participants,
      mediaType: row.mediaType as CallMediaType,
      direction: row.direction as CallDirection,
      status: isExpired ? ('MISSED' as CallStatus) : (row.status as CallStatus),
      expired: Boolean(isExpired),
      answered: Boolean(row.answeredAt),
      excludedFromMetrics: isCallExcludedFromMetrics({
        convExclude: convRow?.excludeFromMetrics,
        convIsGroup: convRow?.isGroup,
        convExternalThreadId: convRow?.externalThreadId,
        contactExclude: contactRow?.excludeFromMetrics,
      }),
      feedbackSubmitted: row.feedbackRating !== null && row.feedbackRating !== undefined,
      iceServers: callConfig.iceServers,
      callSurvey: {
        ...callConfig.feedbackSurvey,
        criteria: callConfig.feedbackSurvey.criteria.filter((c) => c.isActive !== false),
      },
    };
  }

  public async submitGuestFeedback(params: {
    token: string;
    rating?: number;
    criteriaScores?: Record<string, unknown>;
    comment?: string | null;
  }) {
    const clean = String(params.token || '').trim();
    if (!clean) {
      const err: any = new Error('Token panggilan tidak valid.');
      err.statusCode = 400;
      throw err;
    }

    const [row] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);
    if (!row) {
      const err: any = new Error('Ruang panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    if (!row.answeredAt) {
      const err: any = new Error('Penilaian hanya dapat diberikan setelah panggilan tersambung.');
      err.statusCode = 409;
      throw err;
    }
    if (row.feedbackRating !== null && row.feedbackRating !== undefined) {
      return { ok: true, alreadySubmitted: true };
    }

    const callConfig = await this.getCallConfig(row.companyId);
    const comment = String(params.comment || '').trim().slice(0, 500) || null;
    let computed: ReturnType<typeof computeCallFeedbackSubmission>;
    try {
      computed = computeCallFeedbackSubmission({
        survey: callConfig.feedbackSurvey,
        criteriaScores: params.criteriaScores,
        fallbackRating: params.rating,
        comment,
      });
    } catch (valErr: any) {
      const err: any = new Error(valErr?.message || 'Penilaian tidak valid.');
      err.statusCode = 400;
      throw err;
    }

    const now = new Date();
    const existingMeta = parseMetaJson(row.metadataJson);
    const nextMeta = {
      ...existingMeta,
      callOverallScore: computed.overallScore,
      callCriteriaScores:
        Object.keys(computed.normalizedScores).length > 0 ? computed.normalizedScores : undefined,
      callCriteriaDetails: computed.details.length > 0 ? computed.details : undefined,
    };

    await db
      .update(callSessions)
      .set({
        feedbackRating: computed.rating,
        feedbackComment: comment,
        feedbackSubmittedAt: now,
        metadataJson: JSON.stringify(nextMeta),
        updatedAt: now,
      })
      .where(eq(callSessions.id, row.id));

    liveEvents.emitForCompany(row.companyId, 'calls:update', {
      action: 'feedback_submitted',
      callId: row.id,
      rating: computed.rating,
      overallScore: computed.overallScore,
    });
    return {
      ok: true,
      alreadySubmitted: false,
      rating: computed.rating,
      overallScore: computed.overallScore,
    };
  }

  public async getCallAnalytics(params: {
    companyId?: string;
    start?: Date | null;
    end?: Date | null;
    channel?: string | null;
    session?: string | null;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const rows = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.companyId, companyId))
      .orderBy(desc(callSessions.startedAt))
      .limit(5000);

    const channelFilter = params.channel ? params.channel.trim().toUpperCase() : null;
    const sessionFilter =
      params.session && params.session !== 'all' ? params.session.trim().toLowerCase() : null;

    const timeAndChannelFiltered = rows.filter((r) => {
      if (channelFilter && (r.channel || '').toUpperCase() !== channelFilter) return false;
      const t = r.startedAt.getTime();
      if (params.start && t < params.start.getTime()) return false;
      if (params.end && t > params.end.getTime()) return false;
      return true;
    });

    const convIds = Array.from(new Set(timeAndChannelFiltered.map((r) => r.conversationId)));
    const convById = new Map<
      string,
      {
        excludeFromMetrics: boolean;
        isGroup: boolean;
        externalThreadId: string | null;
        wahaSession: string | null;
      }
    >();
    if (convIds.length > 0) {
      const convRows = await db
        .select({
          id: conversations.id,
          excludeFromMetrics: conversations.excludeFromMetrics,
          isGroup: conversations.isGroup,
          externalThreadId: conversations.externalThreadId,
          wahaSession: conversations.wahaSession,
        })
        .from(conversations)
        .where(inArray(conversations.id, convIds));
      for (const c of convRows) {
        convById.set(c.id, {
          excludeFromMetrics: Boolean(c.excludeFromMetrics),
          isGroup: Boolean(c.isGroup),
          externalThreadId: c.externalThreadId,
          wahaSession: c.wahaSession,
        });
      }
    }

    const contactIds = Array.from(new Set(timeAndChannelFiltered.map((r) => r.contactId)));
    const contactById = new Map<string, { name: string; excludeFromMetrics: boolean }>();
    if (contactIds.length > 0) {
      const contactRows = await db
        .select({
          id: contacts.id,
          namaLengkap: contacts.namaLengkap,
          namaPanggilan: contacts.namaPanggilan,
          excludeFromMetrics: contacts.excludeFromMetrics,
        })
        .from(contacts)
        .where(inArray(contacts.id, contactIds));
      for (const c of contactRows) {
        contactById.set(c.id, {
          name: c.namaPanggilan || c.namaLengkap,
          excludeFromMetrics: Boolean(c.excludeFromMetrics),
        });
      }
    }

    const sessionFiltered = sessionFilter
      ? timeAndChannelFiltered.filter((r) => {
          const sess = (r.wahaSession || convById.get(r.conversationId)?.wahaSession || '')
            .trim()
            .toLowerCase();
          return sess === sessionFilter;
        })
      : timeAndChannelFiltered;

    let excludedCount = 0;
    const assessedRows: CallAnalyticsInputRow[] = [];

    for (const r of sessionFiltered) {
      const conv = convById.get(r.conversationId);
      const contact = contactById.get(r.contactId);
      if (
        isCallExcludedFromMetrics({
          convExclude: conv?.excludeFromMetrics,
          convIsGroup: conv?.isGroup,
          convExternalThreadId: conv?.externalThreadId,
          contactExclude: contact?.excludeFromMetrics,
        })
      ) {
        excludedCount += 1;
        continue;
      }

      const meta = parseMetaJson(r.metadataJson);
      const rawOverall =
        typeof meta.callOverallScore === 'number'
          ? meta.callOverallScore
          : typeof meta.csatOverallScore === 'number'
            ? meta.csatOverallScore
            : null;
      const rawDetails = Array.isArray(meta.callCriteriaDetails)
        ? meta.callCriteriaDetails.filter(
            (d: any) =>
              d && typeof d === 'object' && typeof d.key === 'string' && typeof d.score === 'number'
          )
        : [];

      assessedRows.push({
        id: r.id,
        channel: r.channel,
        mediaType: r.mediaType,
        direction: r.direction,
        status: r.status,
        answeredAt: r.answeredAt,
        durationSec: r.durationSec,
        agentName: r.assignedAgentName,
        contactName: contact?.name || 'Pelanggan',
        feedbackRating: r.feedbackRating,
        feedbackOverallScore: rawOverall,
        criteriaDetails: rawDetails,
        feedbackComment: r.feedbackComment,
        feedbackSubmittedAt: r.feedbackSubmittedAt,
        startedAt: r.startedAt,
      });
    }

    return buildCallAnalytics(assessedRows, excludedCount);
  }

  public async guestJoinCall(
    token: string,
    opts?: { participantId?: string; displayName?: string }
  ) {
    const clean = String(token || '').trim();
    const [row] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);

    if (!row) {
      const err: any = new Error('Ruang panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    if (
      row.status === 'ENDED' ||
      row.status === 'REJECTED' ||
      row.status === 'MISSED' ||
      (row.guestTokenExpiresAt && row.guestTokenExpiresAt.getTime() < Date.now() && row.status !== 'ACTIVE')
    ) {
      const err: any = new Error('Sesi panggilan ini sudah berakhir atau kedaluwarsa.');
      err.statusCode = 410;
      throw err;
    }

    const callConfig = await this.getCallConfig(row.companyId);
    const hydrated = await this.hydrateCallSession(row);
    const isGroup = hydrated.isGroup;

    const now = new Date();
    const nowIso = now.toISOString();
    const existingParticipants = callSignalHub.getParticipants(row.id);
    const existingGuestCount = existingParticipants.filter((p) => p.role === 'guest').length;
    const participantId =
      String(opts?.participantId || '').trim() ||
      (isGroup ? `guest_${crypto.randomBytes(4).toString('hex')}` : 'guest');
    const cleanDisplayName = String(opts?.displayName || '').trim().slice(0, 60);
    const displayName =
      cleanDisplayName ||
      (!isGroup ? hydrated.contactName || 'Pelanggan' : `Peserta ${existingGuestCount + 1}`);

    const participant: CallParticipantInfo = {
      participantId,
      role: 'guest',
      displayName,
      joinedAt: nowIso,
      muted: false,
      videoEnabled: row.mediaType === 'VIDEO',
      screenSharing: false,
    };

    const existingBeforeJoin = existingParticipants.filter((p) => p.participantId !== participantId);
    const updatedParticipants = isGroup
      ? callSignalHub.upsertParticipant(row.id, participant)
      : existingParticipants;

    let latestHydrated = hydrated;
    if (row.direction === 'INBOUND' && row.status !== 'ACTIVE') {
      // Customer opened the redirected link -> ring online CS agents in CRM!
      liveEvents.emitForCompany(row.companyId, 'calls:incoming', {
        call: hydrated,
        iceServers: callConfig.iceServers,
      });
    } else if (row.direction === 'OUTBOUND') {
      const [updated] = await db
        .update(callSessions)
        .set({
          status: 'ACTIVE',
          answeredAt: row.answeredAt || now,
          updatedAt: now,
        })
        .where(eq(callSessions.id, row.id))
        .returning();
      await this.upsertCallChatMessage({ sessionRow: updated });
      latestHydrated = await this.hydrateCallSession(updated);
      liveEvents.emitForCompany(row.companyId, 'calls:update', {
        action: 'guest_joined',
        call: latestHydrated,
      });
    } else if (isGroup) {
      liveEvents.emitForCompany(row.companyId, 'calls:update', {
        action: 'participant_joined',
        call: latestHydrated,
      });
    }

    if (isGroup) {
      const joinSignal: CallSignalPayload = {
        kind: 'participant_joined',
        from: 'system',
        fromParticipantId: participantId,
        fromDisplayName: displayName,
        participant,
        participants: updatedParticipants,
        sentAt: nowIso,
      };
      callSignalHub.pushToAgent(row.id, row.companyId, joinSignal);
      callSignalHub.emitToGuestOnly(row.id, joinSignal);
    }

    return {
      callId: row.id,
      status: row.direction === 'OUTBOUND' ? 'ACTIVE' : row.status,
      mediaType: row.mediaType as CallMediaType,
      direction: row.direction as CallDirection,
      isGroup,
      participantId,
      displayName,
      participants: isGroup ? existingBeforeJoin : [],
      allParticipants: isGroup ? updatedParticipants : [],
      iceServers: callConfig.iceServers,
      bufferedSignals: callSignalHub.getBufferedForGuest(
        row.id,
        isGroup ? participantId : undefined
      ),
    };
  }

  public async guestLeaveCall(token: string, participantId?: string) {
    const clean = String(token || '').trim();
    const [row] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);
    if (!row) return { ok: true, ended: true };

    const hydrated = await this.hydrateCallSession(row);
    const cleanPid = String(participantId || '').trim();
    if (hydrated.isGroup && cleanPid) {
      const { removed, participants } = callSignalHub.removeParticipant(row.id, cleanPid);
      const leaveSignal: CallSignalPayload = {
        kind: 'participant_left',
        from: 'system',
        fromParticipantId: cleanPid,
        fromDisplayName: removed?.displayName,
        participant: removed || undefined,
        participants,
        sentAt: new Date().toISOString(),
      };
      callSignalHub.pushToAgent(row.id, row.companyId, leaveSignal);
      callSignalHub.emitToGuestOnly(row.id, leaveSignal);

      const updatedHydrated = await this.hydrateCallSession(row);
      liveEvents.emitForCompany(row.companyId, 'calls:update', {
        action: 'participant_left',
        call: updatedHydrated,
      });
      return { ok: true, ended: false, participants };
    }

    await this.endCall({
      callId: row.id,
      companyId: row.companyId,
      from: 'guest',
      reason: 'caller_hangup',
    });
    return { ok: true, ended: true };
  }

  public async guestRejectCall(token: string) {
    const clean = String(token || '').trim();
    const [row] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);
    if (!row) return { ok: true };
    if (row.status === 'ENDED' || row.status === 'REJECTED' || row.status === 'MISSED') {
      return { ok: true };
    }
    const hydrated = await this.hydrateCallSession(row);
    if (hydrated.isGroup) {
      // One group member declining does not terminate the shared group call room
      return { ok: true, isGroup: true };
    }
    await this.rejectCall({
      callId: row.id,
      companyId: row.companyId,
      reason: 'caller_rejected',
    });
    return { ok: true };
  }

  public async relayAgentSignal(params: {
    callId: string;
    companyId?: string;
    agentName?: string | null;
    signal: Omit<CallSignalPayload, 'from' | 'sentAt'>;
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select({ id: callSessions.id })
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);
    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const fromParticipantId = params.signal.fromParticipantId || 'agent';
    const payload: CallSignalPayload = {
      ...params.signal,
      from: 'agent',
      fromParticipantId,
      fromDisplayName: params.signal.fromDisplayName || params.agentName || 'CS',
      sentAt: new Date().toISOString(),
    };

    if (payload.kind === 'participant_state') {
      callSignalHub.updateParticipantState(row.id, fromParticipantId, {
        muted: payload.muted,
        videoEnabled: payload.videoEnabled,
        screenSharing: payload.screenSharing,
      });
      callSignalHub.emitToGuestOnly(row.id, payload);
      return { ok: true };
    }

    if (payload.toParticipantId && !payload.toParticipantId.startsWith('agent')) {
      callSignalHub.pushToParticipant(row.id, payload.toParticipantId, payload);
      return { ok: true };
    }

    callSignalHub.pushToGuest(row.id, payload);
    return { ok: true };
  }

  public async relayGuestSignal(params: {
    token: string;
    signal: Omit<CallSignalPayload, 'from' | 'sentAt'>;
  }) {
    const clean = String(params.token || '').trim();
    const [row] = await db
      .select({ id: callSessions.id, companyId: callSessions.companyId })
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);
    if (!row) {
      const err: any = new Error('Ruang panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const fromParticipantId = params.signal.fromParticipantId || 'guest';
    const senderInfo = callSignalHub
      .getParticipants(row.id)
      .find((p) => p.participantId === fromParticipantId);
    const payload: CallSignalPayload = {
      ...params.signal,
      from: 'guest',
      fromParticipantId,
      fromDisplayName: params.signal.fromDisplayName || senderInfo?.displayName || 'Peserta',
      sentAt: new Date().toISOString(),
    };

    if (payload.kind === 'participant_state') {
      callSignalHub.updateParticipantState(row.id, fromParticipantId, {
        muted: payload.muted,
        videoEnabled: payload.videoEnabled,
        screenSharing: payload.screenSharing,
      });
      callSignalHub.pushToAgent(row.id, row.companyId, payload);
      callSignalHub.emitToGuestOnly(row.id, payload);
      return { ok: true };
    }

    const targetId = String(payload.toParticipantId || '').trim();
    if (targetId && !targetId.startsWith('agent')) {
      // Guest-to-guest signal in a multi-participant group call
      callSignalHub.pushToParticipant(row.id, targetId, payload);
      return { ok: true };
    }

    callSignalHub.pushToAgent(row.id, row.companyId, payload);
    return { ok: true };
  }

  public async saveCallRecording(params: {
    callId: string;
    companyId?: string;
    agentId?: string | null;
    agentName?: string | null;
    buffer?: Buffer;
    base64?: string;
    mimeType?: string;
    fileName?: string;
    durationSec?: number;
    mediaKind?: 'audio' | 'video';
  }) {
    const companyId = getActiveCompanyId(params.companyId);
    const [row] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, params.callId), eq(callSessions.companyId, companyId)))
      .limit(1);

    if (!row) {
      const err: any = new Error('Sesi panggilan tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const [conv] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, row.conversationId))
      .limit(1);
    const [contact] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.id, row.contactId))
      .limit(1);

    const mediaKind: 'audio' | 'video' =
      params.mediaKind === 'video' || String(params.mimeType || '').toLowerCase().startsWith('video/')
        ? 'video'
        : 'audio';
    const cleanMime = String(params.mimeType || (mediaKind === 'video' ? 'video/webm' : 'audio/webm'))
      .split(';')[0]
      .trim()
      .toLowerCase();
    const durationSec = Math.max(0, Math.round(Number(params.durationSec || 0)));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const defaultExt = mediaKind === 'video' ? '.webm' : '.weba';
    const originalFileName =
      String(params.fileName || '').trim() ||
      `rekaman-${mediaKind === 'video' ? 'vc' : 'telepon'}-${stamp}${defaultExt}`;
    const contactName =
      conv?.channelDisplayName || contact?.namaLengkap || contact?.nomorWhatsapp || 'Pelanggan';
    const chLabel = CHANNEL_LABELS[row.channel] || row.channel;
    const channelBadge = row.wahaSession ? `${chLabel} • ${row.wahaSession}` : chLabel;
    const recorderName = params.agentName || row.assignedAgentName || 'CS';

    const metadata = {
      companyId,
      conversationId: row.conversationId,
      contactId: row.contactId,
      contactName,
      channel: row.channel,
      sessionName: row.wahaSession || undefined,
      senderName: recorderName,
      source: 'UPLOAD' as const,
      originalFileName,
      label: channelBadge,
    };

    const saved = params.buffer
      ? await saveMediaBufferFile({
          buffer: params.buffer,
          mimeType: cleanMime,
          fileName: originalFileName,
          maxBytes: 48 * 1024 * 1024,
          fallbackExt: defaultExt,
          metadata,
        })
      : await saveBase64MediaFile({
          base64: String(params.base64 || ''),
          mimeType: cleanMime,
          fileName: originalFileName,
          maxBytes: 48 * 1024 * 1024,
          fallbackExt: defaultExt,
          metadata,
        });

    const existingMeta = parseMetaJson(row.metadataJson);
    const prevRecordings: Array<Record<string, any>> = Array.isArray(existingMeta.recordings)
      ? existingMeta.recordings
      : [];
    const newRecEntry = {
      url: saved.relativeUrl,
      mimeType: saved.mimeType,
      mediaKind,
      fileName: originalFileName,
      durationSec,
      recordedByAgentId: params.agentId || null,
      recordedByAgentName: recorderName,
      createdAt: new Date().toISOString(),
    };
    const nextSessionMeta = {
      ...existingMeta,
      recordingUrl: saved.relativeUrl,
      recordingMimeType: saved.mimeType,
      recordingMediaKind: mediaKind,
      recordingFileName: originalFileName,
      recordingDurationSec: durationSec,
      recordedByAgentName: recorderName,
      recordings: [...prevRecordings, newRecEntry],
    };

    const now = new Date();
    const [updatedSession] = await db
      .update(callSessions)
      .set({
        metadataJson: JSON.stringify(nextSessionMeta),
        updatedAt: now,
      })
      .where(eq(callSessions.id, row.id))
      .returning();

    // Ensure a timeline CALL message exists & attach the playable recording to the conversation session
    const chatMessageId = await this.upsertCallChatMessage({
      sessionRow: updatedSession,
      extraMeta: {
        recordingUrl: saved.relativeUrl,
        recordingMimeType: saved.mimeType,
        recordingMediaKind: mediaKind,
        recordingFileName: originalFileName,
        recordingDurationSec: durationSec,
        recordedByAgentName: recorderName,
      },
    });

    await db
      .update(chatMessages)
      .set({
        mediaUrl: saved.relativeUrl,
        mediaType: mediaKind,
        mediaName: originalFileName,
      })
      .where(eq(chatMessages.id, chatMessageId));

    const hydrated = await this.hydrateCallSession(updatedSession);
    liveEvents.emitForCompany(companyId, 'conversations:update', {
      conversationId: row.conversationId,
      channel: row.channel,
    });
    liveEvents.emitForCompany(companyId, 'calls:update', {
      action: 'recording_saved',
      call: hydrated,
      recording: newRecEntry,
    });

    return {
      ...newRecEntry,
      call: hydrated,
    };
  }

  public async findCallIdByGuestToken(token: string): Promise<{ id: string; companyId: string } | null> {
    const clean = String(token || '').trim();
    if (!clean) return null;
    const [row] = await db
      .select({ id: callSessions.id, companyId: callSessions.companyId })
      .from(callSessions)
      .where(eq(callSessions.guestToken, clean))
      .limit(1);
    return row || null;
  }
}

export const callService = new CallService();
