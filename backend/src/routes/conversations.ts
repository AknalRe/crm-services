import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { and, eq, ne, desc, asc, gt, gte, lt, lte, inArray, ilike, like, isNotNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  conversations,
  chatMessages,
  contacts,
  contactIdentities,
  crmAgents,
  cannedResponses,
  csatResponses,
  channelAccounts,
} from '../db/schema';
import {
  wahaService,
  WahaInteractiveButtonInput,
  WahaLocationData,
  WahaSendResult,
  WahaSharedContactItem,
  formatInteractiveButtonsFallbackText,
  formatLinkPreviewFallbackText,
} from '../services/waha.service';
import { fromWahaChatId, normalizePhoneNumber, toWahaChatId } from '../services/phone.utils';
import { licenseService } from '../services/license.service';
import { liveEvents } from '../services/events.service';
import {
  getActiveCompanyId,
  getCompanySettingValue,
  runWithCompany,
  upsertCompanySetting,
} from '../services/tenantContext';
import { getAiAgentConfig, AI_DM_CHANNELS } from '../services/ai.service';
import { OmnichannelType, sendOutboundChannelMessage } from '../services/channel.service';
import {
  buildCsatSnapshot,
  DEFAULT_CSAT_CTA_TEMPLATE,
  extractCsatCriteriaDetails,
  parseCsatSurveyConfig,
  resolveCsatProfileForConversation,
} from '../services/csat.service';
import {
  getCurrentAuthUser,
  getRequestCompanyId,
  getSettingMap,
  hasUserPermission,
  requirePermission,
} from './auth';
import { inferMimeFromFilename, readUploadedMediaAsDataUri, saveBase64MediaFile, saveMediaBufferFile } from './media';
import { extractInboundWahaMediaMeta, pickBestContactDisplayName, isGenericDisplayName } from './waha';
import { syncWhatsAppProfile } from '../services/profile.service';
import { syncRecentWhatsAppChatMessages } from '../services/chatSync.service';
import { getEscalationQueue } from '../services/mcpClient.service';
import { BroadcastService } from '../services/broadcast.service';
import crypto from 'crypto';

const VALID_STATUSES = new Set(['OPEN', 'PENDING', 'RESOLVED']);

export interface ResolvedMention {
  token: string;
  jid: string | null;
  phone: string | null;
  name: string | null;
  contactId: string | null;
}

// Extract @mention tokens (phone or @lid digits) from message text, quoted snippet, and stored WAHA mention JIDs
export function collectMentionTokens(
  body?: string | null,
  metadataJson?: string | null,
  replyToBody?: string | null
): Map<string, string | null> {
  const tokens = new Map<string, string | null>();
  for (const text of [body, replyToBody]) {
    for (const m of String(text || '').matchAll(/@\+?(\d{6,20})\b/g)) {
      if (!tokens.has(m[1])) tokens.set(m[1], null);
    }
  }
  if (metadataJson) {
    try {
      const meta = JSON.parse(metadataJson);
      if (Array.isArray(meta?.mentions)) {
        for (const raw of meta.mentions) {
          const jid = String(raw || '').trim();
          const digits = jid.replace(/@.*$/, '').replace(/\D/g, '');
          if (digits.length >= 6) tokens.set(digits, jid.includes('@') ? jid : null);
        }
      }
    } catch {
      // ignore invalid metadata
    }
  }
  return tokens;
}

function collectMentionHints(metadataJson?: string | null): Map<string, string> {
  const hints = new Map<string, string>();
  if (!metadataJson) return hints;
  try {
    const meta = JSON.parse(metadataJson);
    const rawHints = meta?.mentionHints;
    if (rawHints && typeof rawHints === 'object') {
      for (const [key, val] of Object.entries(rawHints)) {
        const name = typeof val === 'string' ? val.trim() : '';
        if (!name || isGenericDisplayName(name)) continue;
        const digits = String(key).replace(/@.*$/, '').replace(/\D/g, '');
        if (digits) hints.set(digits, name);
      }
    }
  } catch {
    // ignore invalid metadata
  }
  return hints;
}

function phoneLookupVariants(phone: string): string[] {
  return Array.from(
    new Set([phone, `+${phone}`, phone.startsWith('62') ? `0${phone.slice(2)}` : ''].filter(Boolean))
  );
}

// Resolve mentioned numbers (including @lid mentions across forwarded/quoted chats) to CRM names and phones
export async function resolveMessageMentions(params: {
  companyId: string;
  messages: Array<
    Pick<
      typeof chatMessages.$inferSelect,
      'id' | 'body' | 'metadataJson' | 'wahaSession' | 'direction' | 'senderName' | 'senderPhone' | 'senderJid'
    > & { replyToBody?: string | null }
  >;
  extraSenderNames?: Map<string, string>;
}): Promise<Map<string, ResolvedMention[]>> {
  const result = new Map<string, ResolvedMention[]>();
  const sessionForLookup = params.messages.find((m) => m.wahaSession)?.wahaSession || undefined;
  const perMessage = new Map<string, Map<string, string | null>>();
  const allTokens = new Map<string, string | null>();
  const tokenSessionMap = new Map<string, string>();
  const hintNames = new Map<string, string>();

  for (const msg of params.messages) {
    const tokens = collectMentionTokens(msg.body, msg.metadataJson, msg.replyToBody);
    if (tokens.size === 0) continue;
    perMessage.set(msg.id, tokens);
    for (const [k, v] of collectMentionHints(msg.metadataJson)) {
      if (!hintNames.has(k)) hintNames.set(k, v);
    }
    for (const [t, jid] of tokens) {
      if (!allTokens.has(t) || (!allTokens.get(t) && jid)) allTokens.set(t, jid);
      if (msg.wahaSession && !tokenSessionMap.has(t)) tokenSessionMap.set(t, msg.wahaSession);
    }
  }
  if (allTokens.size === 0) return result;

  const senderNames = new Map<string, string>();
  if (params.extraSenderNames) {
    for (const [k, v] of params.extraSenderNames) {
      if (!senderNames.has(k) && v && !isGenericDisplayName(v)) senderNames.set(k, v);
    }
  }
  for (const msg of params.messages) {
    if (msg.direction !== 'INBOUND' || !msg.senderName) continue;
    const keys = [
      msg.senderPhone ? msg.senderPhone.replace(/\D/g, '') : '',
      msg.senderJid ? msg.senderJid.replace(/@.*$/, '').replace(/\D/g, '') : '',
    ].filter(Boolean);
    for (const k of keys) {
      if (!senderNames.has(k) && !isGenericDisplayName(msg.senderName)) senderNames.set(k, msg.senderName);
    }
  }

  const candidateLidJids = new Set<string>();
  const directNumericPhones = new Set<string>();
  for (const [token, jid] of allTokens) {
    if (jid && jid.toLowerCase().endsWith('@lid')) {
      candidateLidJids.add(jid);
    } else if (!jid) {
      candidateLidJids.add(`${token}@lid`);
      const norm = normalizePhoneNumber(token);
      if (norm && norm.length <= 14) directNumericPhones.add(norm);
    } else {
      const norm = normalizePhoneNumber(jid.replace(/@.*$/, ''));
      if (norm) directNumericPhones.add(norm);
    }
  }
  const lidJids = Array.from(candidateLidJids);
  const directPhoneVariants = Array.from(new Set(Array.from(directNumericPhones).flatMap(phoneLookupVariants)));
  const identityByLid = new Map<string, string>();
  const dbPhoneByLid = new Map<string, string>();

  if (lidJids.length > 0 || directPhoneVariants.length > 0) {
    const [idRows, lidConvs, crossMsgRows] = await Promise.all([
      lidJids.length > 0
        ? db
          .select({ externalId: contactIdentities.externalId, contactId: contactIdentities.contactId })
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.companyId, params.companyId),
              eq(contactIdentities.channel, 'WHATSAPP'),
              inArray(contactIdentities.externalId, lidJids)
            )
          )
        : Promise.resolve([]),
      lidJids.length > 0
        ? db
          .select({
            externalThreadId: conversations.externalThreadId,
            contactId: conversations.contactId,
            pushName: conversations.pushName,
          })
          .from(conversations)
          .where(
            and(
              eq(conversations.companyId, params.companyId),
              eq(conversations.channel, 'WHATSAPP'),
              inArray(conversations.externalThreadId, lidJids)
            )
          )
        : Promise.resolve([]),
      db
        .select({
          senderJid: chatMessages.senderJid,
          senderPhone: chatMessages.senderPhone,
          senderName: chatMessages.senderName,
        })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.companyId, params.companyId),
            eq(chatMessages.direction, 'INBOUND'),
            or(
              lidJids.length > 0 ? inArray(chatMessages.senderJid, lidJids) : sql`false`,
              directPhoneVariants.length > 0 ? inArray(chatMessages.senderPhone, directPhoneVariants) : sql`false`
            )
          )
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(200),
    ]);

    for (const r of idRows) identityByLid.set(r.externalId.toLowerCase(), r.contactId);
    for (const lc of lidConvs) {
      if (!lc.externalThreadId) continue;
      const lowerExt = lc.externalThreadId.toLowerCase();
      if (lc.contactId && !identityByLid.has(lowerExt)) {
        identityByLid.set(lowerExt, lc.contactId);
      }
      const d = lc.externalThreadId.replace(/@.*$/, '').replace(/\D/g, '');
      if (d && lc.pushName && !isGenericDisplayName(lc.pushName) && !senderNames.has(d)) {
        senderNames.set(d, lc.pushName);
      }
    }
    for (const cm of crossMsgRows) {
      const sDigits = cm.senderJid ? cm.senderJid.replace(/@.*$/, '').replace(/\D/g, '') : '';
      const pNorm = cm.senderPhone ? normalizePhoneNumber(cm.senderPhone) : '';
      if (sDigits && pNorm && !dbPhoneByLid.has(sDigits)) {
        dbPhoneByLid.set(sDigits, pNorm);
      }
      if (cm.senderName && !isGenericDisplayName(cm.senderName)) {
        if (sDigits && !senderNames.has(sDigits)) senderNames.set(sDigits, cm.senderName);
        if (pNorm && !senderNames.has(pNorm)) senderNames.set(pNorm, cm.senderName);
      }
    }
  }

  const phoneByToken = new Map<string, string | null>();
  const lidResolvedNames = new Map<string, string>();
  let lidResolveBudget = 12;

  for (const [token, jid] of allTokens) {
    const assumedLidJid =
      jid && jid.toLowerCase().endsWith('@lid')
        ? jid
        : !jid && identityByLid.has(`${token}@lid`)
          ? `${token}@lid`
          : !jid && token.length >= 14
            ? `${token}@lid`
            : null;

    if (assumedLidJid) {
      let phone = dbPhoneByLid.get(token) || null;
      const hasLocalName = Boolean(
        senderNames.get(token) ||
        (phone && senderNames.get(phone)) ||
        hintNames.get(token)
      );
      if ((!phone || !hasLocalName) && lidResolveBudget > 0) {
        lidResolveBudget -= 1;
        const tokenSession = tokenSessionMap.get(token) || sessionForLookup;
        const resolved = await wahaService
          .resolveLidIdentity(tokenSession, assumedLidJid)
          .catch(() => ({ phone: null, name: null }));
        if (!phone && resolved.phone) phone = resolved.phone;
        if (resolved.name && !isGenericDisplayName(resolved.name)) {
          lidResolvedNames.set(token, resolved.name);
        }
      }
      phoneByToken.set(token, phone);
    } else {
      phoneByToken.set(token, normalizePhoneNumber(token) || token);
    }
  }

  const phones = Array.from(new Set(Array.from(phoneByToken.values()).filter(Boolean) as string[]));
  const contactByPhone = new Map<string, { id: string; namaLengkap: string }>();
  const contactById = new Map<string, { id: string; namaLengkap: string; nomorWhatsapp: string | null }>();
  if (phones.length > 0) {
    const variants = Array.from(new Set(phones.flatMap(phoneLookupVariants)));
    const rows = await db
      .select({ id: contacts.id, namaLengkap: contacts.namaLengkap, nomorWhatsapp: contacts.nomorWhatsapp })
      .from(contacts)
      .where(and(eq(contacts.companyId, params.companyId), inArray(contacts.nomorWhatsapp, variants)));
    for (const r of rows) {
      if (r.nomorWhatsapp) {
        contactByPhone.set(normalizePhoneNumber(r.nomorWhatsapp) || r.nomorWhatsapp, r);
      }
    }
  }
  const lidContactIds = Array.from(new Set(identityByLid.values()));
  if (lidContactIds.length > 0) {
    const rows = await db
      .select({ id: contacts.id, namaLengkap: contacts.namaLengkap, nomorWhatsapp: contacts.nomorWhatsapp })
      .from(contacts)
      .where(and(eq(contacts.companyId, params.companyId), inArray(contacts.id, lidContactIds)));
    for (const r of rows) contactById.set(r.id, r);
  }

  const resolvedByToken = new Map<string, ResolvedMention>();
  let waProfileBudget = Math.min(lidResolveBudget, 6);
  for (const [token, jid] of allTokens) {
    let phone = phoneByToken.get(token) || null;
    let contactRow: { id: string; namaLengkap: string; nomorWhatsapp?: string | null } | undefined;
    const lidKey = (jid && jid.toLowerCase().endsWith('@lid') ? jid : `${token}@lid`).toLowerCase();
    if (identityByLid.has(lidKey)) {
      const cid = identityByLid.get(lidKey);
      if (cid) contactRow = contactById.get(cid);
      if (contactRow?.nomorWhatsapp && !phone) {
        phone = normalizePhoneNumber(contactRow.nomorWhatsapp) || contactRow.nomorWhatsapp;
      }
    }
    if (!contactRow && phone) contactRow = contactByPhone.get(phone);
    const pushName =
      senderNames.get(token) ||
      (phone ? senderNames.get(phone) : undefined) ||
      hintNames.get(token) ||
      (phone ? hintNames.get(phone) : undefined) ||
      lidResolvedNames.get(token) ||
      null;
    let best = pickBestContactDisplayName(contactRow?.namaLengkap, pushName, null);
    if ((!best || isGenericDisplayName(best)) && phone && waProfileBudget > 0) {
      waProfileBudget -= 1;
      const prof = await wahaService
        .getWhatsAppProfile(`${phone}@c.us`, tokenSessionMap.get(token) || sessionForLookup)
        .catch(() => null);
      const waName = prof?.name || prof?.pushName || null;
      if (waName && !isGenericDisplayName(waName)) {
        best = waName;
      }
    }
    resolvedByToken.set(token, {
      token,
      jid: jid || (identityByLid.has(lidKey) || token.length >= 14 ? `${token}@lid` : null),
      phone,
      name: best && !isGenericDisplayName(best) ? best : null,
      contactId: contactRow?.id || null,
    });
  }

  for (const [msgId, tokens] of perMessage) {
    const list = Array.from(tokens.keys())
      .map((t) => resolvedByToken.get(t))
      .filter((x): x is ResolvedMention => Boolean(x));
    if (list.length > 0) result.set(msgId, list);
  }
  return result;
}

async function normalizeOutboundBodyAndMentions(params: {
  companyId: string;
  bodyText: string;
  rawMentions?: string[];
  sessionName?: string;
}): Promise<{ bodyText: string; mentions: string[] }> {
  let bodyText = params.bodyText || '';
  const providedByDigits = new Map<string, string>();
  if (Array.isArray(params.rawMentions)) {
    for (const rawM of params.rawMentions) {
      const jid = String(rawM || '').trim();
      if (!jid) continue;
      const d = jid.replace(/@.*$/, '').replace(/\D/g, '');
      if (d) providedByDigits.set(d, jid.includes('@') ? jid : `${d}@c.us`);
    }
  }
  for (const m of bodyText.matchAll(/@\+?(\d{6,20})/g)) {
    const d = m[1];
    if (!providedByDigits.has(d)) {
      providedByDigits.set(d, d.length >= 14 ? `${d}@lid` : `${d}@c.us`);
    }
  }

  const lidEntries = Array.from(providedByDigits.entries()).filter(
    ([digits, jid]) => jid.toLowerCase().endsWith('@lid') || digits.length >= 14
  );
  if (lidEntries.length > 0) {
    const lidJids = lidEntries.map(([digits]) => `${digits}@lid`);
    const [idRows, crossRows] = await Promise.all([
      db
        .select({ externalId: contactIdentities.externalId, contactId: contactIdentities.contactId })
        .from(contactIdentities)
        .where(
          and(
            eq(contactIdentities.companyId, params.companyId),
            eq(contactIdentities.channel, 'WHATSAPP'),
            inArray(contactIdentities.externalId, lidJids)
          )
        ),
      db
        .select({ senderJid: chatMessages.senderJid, senderPhone: chatMessages.senderPhone })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.companyId, params.companyId),
            inArray(chatMessages.senderJid, lidJids),
            isNotNull(chatMessages.senderPhone)
          )
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(50),
    ]);

    const phoneByDigits = new Map<string, string>();
    for (const cr of crossRows) {
      const d = cr.senderJid?.replace(/@.*$/, '').replace(/\D/g, '');
      const p = cr.senderPhone ? normalizePhoneNumber(cr.senderPhone) : '';
      if (d && p && !phoneByDigits.has(d)) phoneByDigits.set(d, p);
    }
    const contactIds = Array.from(new Set(idRows.map((r) => r.contactId)));
    if (contactIds.length > 0) {
      const cRows = await db
        .select({ id: contacts.id, nomorWhatsapp: contacts.nomorWhatsapp })
        .from(contacts)
        .where(and(eq(contacts.companyId, params.companyId), inArray(contacts.id, contactIds)));
      const phoneByCid = new Map(
        cRows
          .filter((c) => Boolean(c.nomorWhatsapp))
          .map((c) => [c.id, normalizePhoneNumber(c.nomorWhatsapp!) || c.nomorWhatsapp!])
      );
      for (const ir of idRows) {
        const d = ir.externalId.replace(/@.*$/, '').replace(/\D/g, '');
        const p = phoneByCid.get(ir.contactId);
        if (d && p && !phoneByDigits.has(d)) phoneByDigits.set(d, p);
      }
    }

    for (const [digits] of lidEntries) {
      let phone = phoneByDigits.get(digits) || null;
      if (!phone) {
        phone = await wahaService
          .resolveLidToPhone(params.sessionName, `${digits}@lid`)
          .catch(() => null);
      }
      if (phone) {
        providedByDigits.delete(digits);
        providedByDigits.set(phone, `${phone}@c.us`);
        bodyText = bodyText.replace(new RegExp(`@\\+?${digits}\\b`, 'g'), `@${phone}`);
      }
    }
  }

  return {
    bodyText,
    mentions: Array.from(providedByDigits.values()),
  };
}

import {
  recordConversationActivity,
  resolveWhatsAppTarget,
  sendCsatCtaForConversation,
} from '../services/csatSender.service';
export {
  recordConversationActivity,
  resolveWhatsAppTarget,
  sendCsatCtaForConversation,
};
const DEFAULT_CSAT_TEMPLATE =
  'Halo {nama_panggilan}, terima kasih telah menghubungi kami. Mohon bantuannya untuk memberikan penilaian layanan kami melalui tautan berikut:\n{link_csat}';

export function selectWhatsAppConversationForSession<
  T extends { wahaSession?: string | null; isGroup?: boolean | null; externalThreadId?: string | null }
>(existingRows: T[], requestedSession?: string | null): T | undefined {
  const directRows = existingRows.filter(
    (c) => !c.isGroup && !(c.externalThreadId || '').toLowerCase().endsWith('@g.us')
  );
  const pool = directRows.length > 0 ? directRows : existingRows;
  const cleanReq = String(requestedSession || '').trim().toLowerCase();
  if (!cleanReq) {
    return pool[0];
  }
  return (
    pool.find((c) => (c.wahaSession || '').trim().toLowerCase() === cleanReq) ||
    pool.find((c) => !(c.wahaSession || '').trim())
  );
}

function resolveRequestAppBaseUrl(req: FastifyRequest): string {
  const rawPrefix = String(req.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
  const fwdPrefix =
    rawPrefix && /^\/app\/[^/]+/i.test(rawPrefix) ? rawPrefix.replace(/\/+$/, '') : '';
  const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (fwdHost) {
    const proto = fwdProto || (req.protocol === 'https' ? 'https' : 'http');
    let appPrefix = fwdPrefix;
    if (!appPrefix) {
      const referer = String(req.headers.referer || '').trim();
      const m = referer.match(/https?:\/\/[^/]+(\/app\/[^/]+)/i);
      if (m) appPrefix = m[1];
    }
    return `${proto}://${fwdHost}${appPrefix}`;
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const u = new URL(referer);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        const appMatch = u.pathname.match(/^(\/app\/[^/]+)/i);
        return `${u.origin}${appMatch ? appMatch[1] : fwdPrefix}`;
      }
    } catch {
      // ignore invalid referer
    }
  }
  const host = String(req.headers.host || '').trim();
  if (!host) return '';
  const proto = fwdProto || (req.protocol === 'https' ? 'https' : 'http');
  return `${proto}://${host}${fwdPrefix}`;
}

const lastSeenSentByConv = new Map<string, string>();

type OutboundMessageKind =
  | 'TEXT'
  | 'MEDIA'
  | 'STICKER'
  | 'LOCATION'
  | 'CONTACT'
  | 'LINK_PREVIEW'
  | 'BUTTONS'
  | 'POLL';

const STICKER_PACK_SETTINGS_KEY = 'crm_sticker_pack_v1';

interface SavedStickerItem {
  id: string;
  name: string;
  mediaUrl: string;
  createdAt: string;
}

async function readSavedStickers(companyId?: string): Promise<SavedStickerItem[]> {
  const raw = await getCompanySettingValue(STICKER_PACK_SETTINGS_KEY, companyId);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x) => x && typeof x.id === 'string' && typeof x.mediaUrl === 'string')
      : [];
  } catch {
    return [];
  }
}

async function writeSavedStickers(items: SavedStickerItem[], companyId?: string): Promise<void> {
  await upsertCompanySetting(
    STICKER_PACK_SETTINGS_KEY,
    JSON.stringify(items.slice(0, 120)),
    companyId
  );
}

interface OutboundLinkPreviewPayload {
  url: string;
  title?: string;
  description?: string;
  caption?: string;
  imageUrl?: string;
  highQuality?: boolean;
}

interface OutboundButtonsPayload {
  header?: string;
  body: string;
  footer?: string;
  fallbackTextOnUnsupported?: boolean;
  buttons: WahaInteractiveButtonInput[];
}

interface OutboundPollPayload {
  question: string;
  options: string[];
  multipleAnswers?: boolean;
}

function buildPollFallbackDisplayText(poll: OutboundPollPayload): string {
  const lines = [`[Polling] ${poll.question.trim()}`];
  poll.options.forEach((opt, idx) => {
    lines.push(`${idx + 1}. ${opt}`);
  });
  return lines.join('\n');
}

async function markWhatsAppConversationSeen(
  conv: typeof conversations.$inferSelect,
  contact: typeof contacts.$inferSelect,
  messagesList: Array<typeof chatMessages.$inferSelect>,
  force = false
): Promise<{ seenSent: boolean; skippedByPrivacy?: boolean; error?: string }> {
  if (((conv.channel || 'WHATSAPP').toUpperCase()) !== 'WHATSAPP') {
    return { seenSent: false };
  }

  const privacy = await wahaService.resolveSessionPrivacy(conv.wahaSession, conv.companyId);
  if (!privacy.readReceipts) {
    return {
      seenSent: false,
      skippedByPrivacy: true,
      error: force
        ? 'Centang 2 biru (Read Receipts) dinonaktifkan pada pengaturan privasi sesi ini.'
        : undefined,
    };
  }
  if (!force && !privacy.autoReadOnOpen) {
    return { seenSent: false, skippedByPrivacy: true };
  }

  const inboundIds = messagesList
    .filter((m) => m.direction === 'INBOUND' && Boolean(m.wahaMessageId))
    .slice(-10)
    .map((m) => String(m.wahaMessageId).trim())
    .filter(Boolean);
  if (inboundIds.length === 0) return { seenSent: false };

  const latestId = inboundIds[inboundIds.length - 1];
  if (!force && lastSeenSentByConv.get(conv.id) === latestId) {
    return { seenSent: false };
  }
  lastSeenSentByConv.set(conv.id, latestId);

  const targetWa = await resolveWhatsAppTarget(conv, contact);
  if (!targetWa) return { seenSent: false };

  const res = await wahaService.sendSeen(targetWa, conv.wahaSession || undefined, {
    messageIds: inboundIds,
  });
  if (!res.success) {
    if (force) lastSeenSentByConv.delete(conv.id);
    return { seenSent: false, error: res.error };
  }
  return { seenSent: true };
}

export function escapeLikePattern(raw: string): string {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}

export interface SearchableChatMessageRow {
  id: string;
  conversationId: string;
  body: string | null;
  mediaName: string | null;
  senderName: string | null;
  direction: string;
  createdAt: Date;
}

export interface ConversationMessageSearchSummary {
  conversationId: string;
  matchCount: number;
  latestMatch: {
    id: string;
    body: string | null;
    mediaName: string | null;
    senderName: string | null;
    direction: string;
    createdAt: Date;
  };
}

export function summarizeConversationMessageMatches(
  rows: SearchableChatMessageRow[]
): ConversationMessageSearchSummary[] {
  const byConv = new Map<string, ConversationMessageSearchSummary>();
  for (const row of rows) {
    const existing = byConv.get(row.conversationId);
    if (!existing) {
      byConv.set(row.conversationId, {
        conversationId: row.conversationId,
        matchCount: 1,
        latestMatch: {
          id: row.id,
          body: row.body,
          mediaName: row.mediaName,
          senderName: row.senderName,
          direction: row.direction,
          createdAt: row.createdAt,
        },
      });
    } else {
      existing.matchCount += 1;
      if (row.createdAt.getTime() > existing.latestMatch.createdAt.getTime()) {
        existing.latestMatch = {
          id: row.id,
          body: row.body,
          mediaName: row.mediaName,
          senderName: row.senderName,
          direction: row.direction,
          createdAt: row.createdAt,
        };
      }
    }
  }
  return Array.from(byConv.values()).sort(
    (a, b) => b.latestMatch.createdAt.getTime() - a.latestMatch.createdAt.getTime()
  );
}

export default async function conversationsRouter(fastify: FastifyInstance) {
  // Enforce Live Chat CRM license, menu access, and granular action permissions
  const checkConvPerm = requirePermission('conversations');
  fastify.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    await checkConvPerm(req, reply);
    if (reply.sent) return;
    try {
      await licenseService.assertFeature('liveChatCrm', undefined, getRequestCompanyId(req));
    } catch (err: any) {
      return reply.status(err.statusCode || 403).send({
        success: false,
        code: 'FEATURE_LOCKED',
        feature: 'liveChatCrm',
        error: err.message,
      });
    }

    const routePath = (req.routeOptions?.url || req.url || '').toLowerCase();
    if (
      (req.method === 'DELETE' || req.method === 'PUT') &&
      (routePath.includes('/messages/') || routePath.includes('/stickers/'))
    ) {
      return requirePermission('conversations.reply', 'conversations.manage')(req, reply);
    }
    if (req.method === 'POST' && routePath.endsWith('/csat-cta')) {
      return requirePermission('conversations.csat')(req, reply);
    }
    if (
      req.method === 'POST' &&
      (routePath.endsWith('/messages') ||
        routePath.endsWith('/open') ||
        routePath.endsWith('/retry') ||
        routePath.endsWith('/typing') ||
        routePath.endsWith('/reaction') ||
        routePath.endsWith('/stickers') ||
        routePath.endsWith('/save-shared-contact'))
    ) {
      return requirePermission('conversations.reply', 'conversations.manage')(req, reply);
    }
    if (
      (req.method === 'PATCH' || req.method === 'POST' || req.method === 'DELETE') &&
      !routePath.endsWith('/read')
    ) {
      return requirePermission('conversations.manage')(req, reply);
    }
  });

  // GET / POST / DELETE Saved Sticker Pack & Auto-Collected WhatsApp Chat Stickers for Live Chat CRM
  fastify.get('/stickers', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const items = await readSavedStickers(companyId);

      // Auto-collect real stickers received/sent across WhatsApp chats in this company
      const waStickerRows = await db
        .select({
          id: chatMessages.id,
          mediaUrl: chatMessages.mediaUrl,
          mediaName: chatMessages.mediaName,
          senderName: chatMessages.senderName,
          wahaSession: chatMessages.wahaSession,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.companyId, companyId),
            isNotNull(chatMessages.mediaUrl),
            or(
              ilike(chatMessages.metadataJson, '%"kind":"STICKER"%'),
              eq(chatMessages.body, '[Stiker]'),
              ilike(chatMessages.mediaUrl, '%.webp%')
            )
          )
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(200);

      const savedUrls = new Set(items.map((s) => s.mediaUrl));
      const seenWaUrls = new Set<string>();
      const whatsappStickers: Array<SavedStickerItem & { wahaSession?: string | null; senderName?: string | null }> = [];
      for (const row of waStickerRows) {
        const u = String(row.mediaUrl || '').trim();
        if (!u || seenWaUrls.has(u) || savedUrls.has(u)) continue;
        seenWaUrls.add(u);
        whatsappStickers.push({
          id: `wa-${row.id}`,
          name: row.mediaName || (row.senderName ? `Dari ${row.senderName}` : 'Stiker WA'),
          mediaUrl: u,
          createdAt: row.createdAt.toISOString(),
          wahaSession: row.wahaSession,
          senderName: row.senderName,
        });
        if (whatsappStickers.length >= 60) break;
      }

      return reply.send({ success: true, data: items, whatsappStickers });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  fastify.post('/stickers', async (req: FastifyRequest<{
    Body: { name?: string; mediaBase64?: string; mimetype?: string; mediaUrl?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const name = String(req.body?.name || '').trim() || `Stiker ${new Date().toLocaleDateString('id-ID')}`;
      let storedUrl = String(req.body?.mediaUrl || '').trim();
      if (!storedUrl && req.body?.mediaBase64) {
        const saved = await saveBase64MediaFile({
          base64: req.body.mediaBase64,
          mimeType: req.body.mimetype || 'image/webp',
          fileName: `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.webp`,
          maxBytes: 5 * 1024 * 1024,
        });
        storedUrl = saved.relativeUrl;
      }
      if (!storedUrl) {
        return reply.status(400).send({ success: false, error: 'File stiker atau URL media stiker wajib disediakan.' });
      }
      const prev = await readSavedStickers(companyId);
      const existing = prev.find((s) => s.mediaUrl === storedUrl);
      if (existing) {
        return reply.send({ success: true, data: existing, alreadyExists: true });
      }
      const nextItem: SavedStickerItem = {
        id: crypto.randomUUID(),
        name,
        mediaUrl: storedUrl,
        createdAt: new Date().toISOString(),
      };
      await writeSavedStickers([nextItem, ...prev], companyId);
      return reply.status(201).send({ success: true, data: nextItem });
    } catch (error: any) {
      return reply.status(400).send({ success: false, error: error.message || 'Gagal menyimpan stiker' });
    }
  });

  fastify.delete('/stickers/:stickerId', async (req: FastifyRequest<{
    Params: { stickerId: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const prev = await readSavedStickers(companyId);
      const next = prev.filter((s) => s.id !== req.params.stickerId);
      await writeSavedStickers(next, companyId);
      return reply.send({ success: true });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST quick save shared contact (vCard) to CRM contacts and optionally open/return its WhatsApp conversation
  fastify.post('/save-shared-contact', async (req: FastifyRequest<{
    Body: {
      fullName?: string;
      phoneNumber?: string;
      organization?: string;
      openConversation?: boolean;
      session?: string;
    };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const rawPhone = String(req.body?.phoneNumber || '').trim();
      const normPhone = normalizePhoneNumber(rawPhone);
      if (!normPhone) {
        return reply.status(400).send({
          success: false,
          error: 'Nomor telepon kontak yang dibagikan tidak valid.',
        });
      }
      const cleanName = String(req.body?.fullName || '').trim() || `+${normPhone}`;
      const cleanOrg = String(req.body?.organization || '').trim();

      const phoneVariants = Array.from(
        new Set([
          normPhone,
          `+${normPhone}`,
          normPhone.startsWith('62') ? `0${normPhone.slice(2)}` : '',
        ].filter(Boolean))
      );
      const existingRows = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, phoneVariants)))
        .limit(1);

      let contactRow = existingRows[0];
      let createdNew = false;

      if (!contactRow) {
        const currentUser = await getCurrentAuthUser(req);
        if (currentUser && !hasUserPermission(currentUser, 'contacts.create')) {
          return reply.status(403).send({
            success: false,
            error: 'Role Anda tidak memiliki izin menambah kontak baru (contacts.create).',
          });
        }
        try {
          await licenseService.assertQuota('contacts', 1, companyId);
        } catch (qErr: any) {
          return reply.status(qErr?.statusCode || 403).send({
            success: false,
            code: qErr?.code,
            error: qErr.message,
          });
        }
        const now = new Date();
        const inserted = await db
          .insert(contacts)
          .values({
            id: crypto.randomUUID(),
            companyId,
            namaLengkap: cleanName,
            nomorWhatsapp: normPhone,
            tags: 'Kontak Dibagikan',
            notes: cleanOrg ? `Perusahaan/Org: ${cleanOrg}` : null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        contactRow = inserted[0];
        createdNew = true;
        liveEvents.emit('contacts:update', { action: 'create', contactId: contactRow.id }, companyId);
      }

      let conversationRow: typeof conversations.$inferSelect | null = null;
      if (req.body?.openConversation && contactRow) {
        const convList = await db
          .select()
          .from(conversations)
          .where(
            and(
              eq(conversations.companyId, companyId),
              eq(conversations.contactId, contactRow.id),
              eq(conversations.channel, 'WHATSAPP')
            )
          )
          .orderBy(desc(conversations.updatedAt));
        const requestedSession = req.body?.session?.trim() || null;
        const matched = selectWhatsAppConversationForSession(convList, requestedSession);
        const targetSession = requestedSession || matched?.wahaSession || null;
        const now = new Date();
        if (matched) {
          const [upd] = await db
            .update(conversations)
            .set({ status: 'OPEN', wahaSession: targetSession, updatedAt: now })
            .where(eq(conversations.id, matched.id))
            .returning();
          conversationRow = upd;
        } else {
          try {
            const [insConv] = await db
              .insert(conversations)
              .values({
                id: crypto.randomUUID(),
                companyId,
                contactId: contactRow.id,
                channel: 'WHATSAPP',
                wahaSession: requestedSession,
                pushName: contactRow.namaLengkap,
                status: 'OPEN',
                sessionStartedAt: now,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            conversationRow = insConv;
          } catch (convErr: any) {
            const code = String(convErr?.code || convErr?.cause?.code || '');
            if (code !== '23505') throw convErr;
            const retryList = await db
              .select()
              .from(conversations)
              .where(
                and(
                  eq(conversations.companyId, companyId),
                  eq(conversations.contactId, contactRow.id),
                  eq(conversations.channel, 'WHATSAPP')
                )
              )
              .orderBy(desc(conversations.updatedAt));
            const fallbackRow = selectWhatsAppConversationForSession(retryList, requestedSession) || retryList[0];
            if (!fallbackRow) throw convErr;
            conversationRow = fallbackRow;
          }
        }
        liveEvents.emit('conversations:update', { conversationId: conversationRow.id }, companyId);
      }

      return reply.status(createdNew ? 201 : 200).send({
        success: true,
        data: {
          contact: contactRow,
          createdNew,
          conversation: conversationRow,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET active agents for conversation assignment
  fastify.get('/agents', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const list = await db
        .select({
          id: crmAgents.id,
          name: crmAgents.name,
          email: crmAgents.email,
          role: crmAgents.role,
          isActive: crmAgents.isActive,
          availabilityStatus: crmAgents.availabilityStatus,
        })
        .from(crmAgents)
        .where(and(eq(crmAgents.companyId, companyId), eq(crmAgents.isActive, true)))
        .orderBy(asc(crmAgents.name));
      return reply.send({ success: true, data: list });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET/POST/PATCH/DELETE canned responses (quick replies)
  fastify.get<{ Querystring: { activeOnly?: string } }>(
    '/canned',
    async (req, reply: FastifyReply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const activeOnly = req.query?.activeOnly === 'true';
        const list = activeOnly
          ? await db
            .select()
            .from(cannedResponses)
            .where(and(eq(cannedResponses.companyId, companyId), eq(cannedResponses.isActive, true)))
            .orderBy(asc(cannedResponses.shortCode))
          : await db
            .select()
            .from(cannedResponses)
            .where(eq(cannedResponses.companyId, companyId))
            .orderBy(asc(cannedResponses.shortCode));
        return reply.send({ success: true, data: list });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  fastify.post('/canned', async (req: FastifyRequest<{
    Body: { shortCode?: string; title?: string; category?: string; content?: string; isActive?: boolean };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const shortCode = String(req.body?.shortCode || '')
        .trim()
        .toLowerCase()
        .replace(/^\/+/, '')
        .replace(/\s+/g, '-');
      const title = String(req.body?.title || '').trim();
      const category = String(req.body?.category || 'Umum').trim() || 'Umum';
      const content = String(req.body?.content || '').trim();
      if (!shortCode || !title || !content) {
        return reply.status(400).send({ success: false, error: 'shortCode, title, dan content wajib diisi' });
      }
      const now = new Date();
      const inserted = await db
        .insert(cannedResponses)
        .values({
          id: crypto.randomUUID(),
          companyId,
          shortCode,
          title,
          category,
          content,
          isActive: req.body?.isActive !== false,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return reply.status(201).send({ success: true, data: inserted[0] });
    } catch (error: any) {
      if (String(error.message || '').toLowerCase().includes('unique')) {
        return reply.status(400).send({ success: false, error: 'Kode singkat sudah digunakan' });
      }
      return reply.status(400).send({ success: false, error: error.message });
    }
  });

  fastify.patch('/canned/:cannedId', async (req: FastifyRequest<{
    Params: { cannedId: string };
    Body: { shortCode?: string; title?: string; category?: string; content?: string; isActive?: boolean };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const patch: Record<string, any> = { updatedAt: new Date() };
      if (req.body?.shortCode !== undefined) {
        const cleanCode = String(req.body.shortCode)
          .trim()
          .toLowerCase()
          .replace(/^\/+/, '')
          .replace(/\s+/g, '-');
        if (!cleanCode) {
          return reply.status(400).send({ success: false, error: 'Kode singkat tidak boleh kosong' });
        }
        patch.shortCode = cleanCode;
      }
      if (req.body?.title !== undefined) {
        const cleanTitle = String(req.body.title).trim();
        if (!cleanTitle) {
          return reply.status(400).send({ success: false, error: 'Judul tidak boleh kosong' });
        }
        patch.title = cleanTitle;
      }
      if (req.body?.category !== undefined) {
        patch.category = String(req.body.category).trim() || 'Umum';
      }
      if (req.body?.content !== undefined) {
        const cleanContent = String(req.body.content).trim();
        if (!cleanContent) {
          return reply.status(400).send({ success: false, error: 'Isi balasan tidak boleh kosong' });
        }
        patch.content = cleanContent;
      }
      if (req.body?.isActive !== undefined) {
        patch.isActive = Boolean(req.body.isActive);
      }

      const [updated] = await db
        .update(cannedResponses)
        .set(patch)
        .where(and(eq(cannedResponses.id, req.params.cannedId), eq(cannedResponses.companyId, companyId)))
        .returning();
      if (!updated) {
        return reply.status(404).send({ success: false, error: 'Template balasan cepat tidak ditemukan' });
      }
      return reply.send({ success: true, data: updated });
    } catch (error: any) {
      if (String(error.message || '').toLowerCase().includes('unique')) {
        return reply.status(400).send({ success: false, error: 'Kode singkat sudah digunakan' });
      }
      return reply.status(400).send({ success: false, error: error.message });
    }
  });

  fastify.delete('/canned/:cannedId', async (req: FastifyRequest<{
    Params: { cannedId: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const deleted = await db
        .delete(cannedResponses)
        .where(and(eq(cannedResponses.id, req.params.cannedId), eq(cannedResponses.companyId, companyId)))
        .returning();
      if (!deleted[0]) {
        return reply.status(404).send({ success: false, error: 'Template balasan cepat tidak ditemukan' });
      }
      return reply.send({ success: true });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET proxy inbound WAHA media safely using unmasked X-Api-Key (authenticated CRM sessions only)
  fastify.get('/media-proxy', async (req: FastifyRequest<{
    Querystring: { url?: string };
  }>, reply: FastifyReply) => {
    try {
      const authUser = await getCurrentAuthUser(req);
      if (!authUser) {
        return reply
          .status(401)
          .header('Cache-Control', 'no-store')
          .send({ success: false, error: 'Autentikasi diperlukan untuk memuat media' });
      }
      const rawUrl = String(req.query?.url || '').trim();
      if (!rawUrl) {
        return reply.status(400).send({ success: false, error: 'Invalid media url' });
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return reply.status(400).send({ success: false, error: 'Invalid media url' });
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return reply.status(400).send({ success: false, error: 'Invalid media protocol' });
      }
      const downloaded = await wahaService.downloadMedia(rawUrl);
      reply.header('Content-Type', downloaded.contentType);
      reply.header('Vary', 'Cookie');
      reply.header('Cache-Control', 'private, max-age=3600');
      return reply.send(downloaded.buffer);
    } catch (error: any) {
      const status = error?.statusCode || error?.response?.status || 502;
      return reply.status(status).send({ success: false, error: error.message || 'Gagal memuat media' });
    }
  });

  // POST on-demand resolve & download media for a message whose mediaUrl was not yet downloaded
  fastify.post('/:id/messages/:messageId/resolve-media', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const { id, messageId } = req.params;

      const [convRow] = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, id), eq(conversations.companyId, companyId)))
        .limit(1);
      if (!convRow?.conv || !convRow?.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const [msgRow] = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, messageId),
            eq(chatMessages.conversationId, id),
            eq(chatMessages.companyId, companyId)
          )
        )
        .limit(1);
      if (!msgRow) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }

      if (msgRow.mediaUrl && msgRow.mediaUrl.startsWith('/api/media/')) {
        return reply.send({
          success: true,
          data: {
            mediaUrl: msgRow.mediaUrl,
            mediaType: msgRow.mediaType,
            mediaName: msgRow.mediaName,
          },
        });
      }

      const conv = convRow.conv;
      const contact = convRow.contact;
      const mediaMetadata = {
        source: msgRow.direction === 'OUTBOUND' ? ('OUTBOUND' as const) : ('INBOUND' as const),
        companyId: conv.companyId,
        conversationId: conv.id,
        contactId: contact.id,
        contactName: contact.namaLengkap || undefined,
        senderName: msgRow.senderName || contact.namaLengkap || undefined,
        senderPhone: msgRow.senderPhone || contact.nomorWhatsapp || undefined,
        channel: conv.channel || 'WHATSAPP',
        label: conv.wahaSession ? `WA • ${conv.wahaSession}` : 'WhatsApp',
      };

      // Case 1: msgRow already holds a raw http(s) WAHA media URL
      if (msgRow.mediaUrl && /^https?:\/\//i.test(msgRow.mediaUrl)) {
        try {
          const downloaded = await wahaService.downloadMedia(msgRow.mediaUrl);
          const saved = await saveMediaBufferFile({
            buffer: downloaded.buffer,
            mimeType: downloaded.contentType,
            fileName: msgRow.mediaName || downloaded.filename,
            maxBytes: 25 * 1024 * 1024,
            metadata: mediaMetadata,
          });
          const resolvedName = msgRow.mediaName || downloaded.filename || saved.filename || null;
          await db
            .update(chatMessages)
            .set({ mediaUrl: saved.relativeUrl, mediaName: resolvedName })
            .where(eq(chatMessages.id, msgRow.id));
          return reply.send({
            success: true,
            data: {
              mediaUrl: saved.relativeUrl,
              mediaType: msgRow.mediaType,
              mediaName: resolvedName,
            },
          });
        } catch {
          // Fall through to fetch from WAHA message endpoint
        }
      }

      // Case 2: Fetch message with downloadMedia=true from WAHA
      if (!msgRow.wahaMessageId) {
        return reply.status(404).send({
          success: false,
          error: 'Berkas dokumen tidak memiliki ID pesan WAHA untuk diunduh ulang.',
        });
      }
      const targetJid =
        conv.externalThreadId?.trim() ||
        (contact.nomorWhatsapp ? toWahaChatId(contact.nomorWhatsapp) : '');
      if (!targetJid) {
        return reply.status(400).send({
          success: false,
          error: 'Nomor tujuan percakapan tidak valid untuk mengunduh berkas.',
        });
      }

      const rawMsg = await wahaService.fetchChatMessageWithMedia(
        targetJid,
        msgRow.wahaMessageId,
        msgRow.wahaSession || conv.wahaSession || undefined
      );
      if (!rawMsg) {
        return reply.status(404).send({
          success: false,
          error: 'Berkas sudah tidak tersedia di riwayat sesi WhatsApp.',
        });
      }

      const mediaMeta = extractInboundWahaMediaMeta(rawMsg);
      let resolvedUrl: string | null = null;
      let resolvedName: string | null = msgRow.mediaName || mediaMeta.mediaName || null;
      const resolvedType = msgRow.mediaType || mediaMeta.mediaType || 'document';

      if (mediaMeta.inlineBase64) {
        const saved = await saveBase64MediaFile({
          base64: mediaMeta.inlineBase64,
          mimeType: mediaMeta.mimetype || undefined,
          fileName: resolvedName || undefined,
          maxBytes: 25 * 1024 * 1024,
          metadata: mediaMetadata,
        });
        resolvedUrl = saved.relativeUrl;
        if (!resolvedName && saved.filename) resolvedName = saved.filename;
      } else if (mediaMeta.rawMediaUrl) {
        try {
          const downloaded = await wahaService.downloadMedia(mediaMeta.rawMediaUrl);
          const saved = await saveMediaBufferFile({
            buffer: downloaded.buffer,
            mimeType: mediaMeta.mimetype || downloaded.contentType,
            fileName: resolvedName || downloaded.filename,
            maxBytes: 25 * 1024 * 1024,
            metadata: mediaMetadata,
          });
          resolvedUrl = saved.relativeUrl;
          if (!resolvedName) resolvedName = downloaded.filename || saved.filename || null;
        } catch {
          resolvedUrl = mediaMeta.rawMediaUrl;
        }
      }

      if (!resolvedUrl) {
        return reply.status(404).send({
          success: false,
          error: 'Berkas media tidak ditemukan atau sudah kedaluwarsa di WhatsApp.',
        });
      }

      await db
        .update(chatMessages)
        .set({
          mediaUrl: resolvedUrl,
          mediaType: resolvedType,
          mediaName: resolvedName,
        })
        .where(eq(chatMessages.id, msgRow.id));

      return reply.send({
        success: true,
        data: {
          mediaUrl: resolvedUrl,
          mediaType: resolvedType,
          mediaName: resolvedName,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Gagal memuat berkas dari WhatsApp',
      });
    }
  });

  // GET search messages across all conversations in the company
  fastify.get<{ Querystring: { q?: string; limit?: string } }>(
    '/search-messages',
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const query = String(req.query?.q || '').trim();
        if (query.length < 2) {
          return reply.send({ success: true, data: [] });
        }
        const parsedLimit = req.query?.limit ? Number(req.query.limit) : 200;
        const limit =
          Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.min(Math.floor(parsedLimit), 300)
            : 200;
        const pattern = `%${escapeLikePattern(query)}%`;

        const rows = await db
          .select({
            id: chatMessages.id,
            conversationId: chatMessages.conversationId,
            body: chatMessages.body,
            mediaName: chatMessages.mediaName,
            senderName: chatMessages.senderName,
            direction: chatMessages.direction,
            createdAt: chatMessages.createdAt,
          })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.companyId, companyId),
              or(
                ilike(chatMessages.body, pattern),
                ilike(chatMessages.mediaName, pattern),
                ilike(chatMessages.senderName, pattern)
              )
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(limit);

        return reply.send({
          success: true,
          data: summarizeConversationMessageMatches(rows),
        });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // GET all conversations
  fastify.get('/', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const authUser = await getCurrentAuthUser(req);
      const canViewAll = hasUserPermission(authUser, 'conversations.view_all');

      const allRows = await db
        .select({
          conv: conversations,
          contact: contacts,
        })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(eq(conversations.companyId, companyId))
        .orderBy(
          desc(sql`COALESCE(${conversations.lastMessageAt}, ${conversations.updatedAt}, ${conversations.createdAt})`),
          desc(conversations.updatedAt)
        );

      const rows = canViewAll
        ? allRows
        : allRows.filter(
          (r) => !r.conv.assignedAgentId || (authUser?.id && r.conv.assignedAgentId === authUser.id)
        );

      const csatRows = await db
        .select()
        .from(csatResponses)
        .where(eq(csatResponses.companyId, companyId))
        .orderBy(desc(csatResponses.sentAt));
      const csatByConv = new Map<string, Array<any>>();
      for (const cr of csatRows) {
        const list = csatByConv.get(cr.conversationId) || [];
        const criteriaDetails = extractCsatCriteriaDetails(cr);
        list.push({
          id: cr.id,
          conversationId: cr.conversationId,
          wahaSession: cr.wahaSession,
          assignedAgentName: cr.assignedAgentName,
          token: cr.token,
          triggerType: cr.triggerType,
          profileName: cr.profileName || null,
          rating: cr.rating,
          overallScore: cr.overallScore ?? cr.rating ?? null,
          criteriaDetails,
          feedback: cr.feedback,
          conversationStartedAt: cr.conversationStartedAt || null,
          conversationResolvedAt: cr.conversationResolvedAt || null,
          sentAt: cr.sentAt,
          submittedAt: cr.submittedAt,
        });
        csatByConv.set(cr.conversationId, list);
      }

      const accountRows = await db
        .select({ id: channelAccounts.id, name: channelAccounts.name })
        .from(channelAccounts)
        .where(eq(channelAccounts.companyId, companyId));
      const accountNameMap = new Map<string, string>();
      for (const acc of accountRows) {
        accountNameMap.set(acc.id, acc.name);
      }

      const convsWithMentionPreview = rows.filter(
        (r) => r.conv.lastMessage && /@\+?\d{6,20}/.test(r.conv.lastMessage)
      );
      let listMentionMap = new Map<string, ResolvedMention[]>();
      if (convsWithMentionPreview.length > 0) {
        const targetConvIds = convsWithMentionPreview.map((r) => r.conv.id);
        const senderHistoryRows = await db
          .select({
            conversationId: chatMessages.conversationId,
            body: chatMessages.body,
            metadataJson: chatMessages.metadataJson,
            senderJid: chatMessages.senderJid,
            senderPhone: chatMessages.senderPhone,
            senderName: chatMessages.senderName,
            wahaSession: chatMessages.wahaSession,
            createdAt: chatMessages.createdAt,
          })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.companyId, companyId),
              inArray(chatMessages.conversationId, targetConvIds),
              ne(chatMessages.messageType, 'ACTIVITY')
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(200);

        const extraSenderNames = new Map<string, string>();
        const latestMetaByConv = new Map<string, string | null>();
        for (const sr of senderHistoryRows) {
          if (!latestMetaByConv.has(sr.conversationId) && sr.metadataJson) {
            latestMetaByConv.set(sr.conversationId, sr.metadataJson);
          }
          if (sr.senderName && !isGenericDisplayName(sr.senderName)) {
            if (sr.senderPhone) {
              const dp = sr.senderPhone.replace(/\D/g, '');
              if (dp && !extraSenderNames.has(dp)) extraSenderNames.set(dp, sr.senderName);
            }
            if (sr.senderJid) {
              const dj = sr.senderJid.replace(/@.*$/, '').replace(/\D/g, '');
              if (dj && !extraSenderNames.has(dj)) extraSenderNames.set(dj, sr.senderName);
            }
          }
        }

        const syntheticMsgs = convsWithMentionPreview.map((r) => ({
          id: r.conv.id,
          body: r.conv.lastMessage || '',
          metadataJson: latestMetaByConv.get(r.conv.id) || null,
          wahaSession: r.conv.wahaSession,
          direction: 'INBOUND',
          senderName: null,
          senderPhone: null,
          senderJid: null,
        }));
        listMentionMap = await resolveMessageMentions({
          companyId,
          messages: syntheticMsgs,
          extraSenderNames,
        });
      }

      const escalationQueue = await getEscalationQueue(companyId).catch(() => []);
      const escalationQueueNoMap = new Map<string, number>(
        escalationQueue.map((q, idx) => [q.id, idx + 1])
      );

      const data = rows.map((r) => ({
        id: r.conv.id,
        contactId: r.conv.contactId,
        escalatedAt: r.conv.escalatedAt || null,
        escalationReason: r.conv.escalationReason || null,
        escalationSummary: r.conv.escalationSummary || null,
        escalationQueueNo: escalationQueueNoMap.get(r.conv.id) || null,
        escalationQueueTotal: escalationQueue.length,
        wahaSession: r.conv.wahaSession,
        pushName: r.conv.pushName || null,
        channelDisplayName: r.conv.channelDisplayName || null,
        externalThreadId: r.conv.externalThreadId || null,
        contextTitle: r.conv.contextTitle || null,
        isGroup: Boolean(r.conv.isGroup || r.conv.externalThreadId?.toLowerCase().endsWith('@g.us')),
        excludeFromMetrics: Boolean(r.conv.excludeFromMetrics),
        excludeReason: r.conv.excludeReason || null,
        channelAccountName: r.conv.channelAccountId
          ? accountNameMap.get(r.conv.channelAccountId) || null
          : null,
        assignedAgentId: r.conv.assignedAgentId,
        assignedAgentName: r.conv.assignedAgentName,
        status: r.conv.status || 'OPEN',
        labels: r.conv.labels,
        lastMessage: r.conv.lastMessage,
        lastMessageMentionedContacts: listMentionMap.get(r.conv.id) || [],
        lastMessageAt: r.conv.lastMessageAt,
        unreadCount: r.conv.unreadCount,
        sessionStartedAt: r.conv.sessionStartedAt || null,
        firstInboundAt: r.conv.firstInboundAt,
        firstResponseAt: r.conv.firstResponseAt,
        lastInboundAt: r.conv.lastInboundAt,
        channel: r.conv.channel,
        channelAccountId: r.conv.channelAccountId,
        resolvedAt: r.conv.resolvedAt,
        csatToken: r.conv.csatToken,
        csatRating: r.conv.csatRating,
        csatOverallScore: r.conv.csatOverallScore ?? r.conv.csatRating ?? null,
        csatFeedback: r.conv.csatFeedback,
        csatSubmittedAt: r.conv.csatSubmittedAt,
        csatHistory: csatByConv.get(r.conv.id) || [],
        createdAt: r.conv.createdAt,
        updatedAt: r.conv.updatedAt,
        contact: r.contact
          ? {
            id: r.contact.id,
            nama_lengkap: r.contact.namaLengkap,
            nama_panggilan: r.contact.namaPanggilan,
            tanggal_lahir: r.contact.tanggalLahir,
            nomor_whatsapp: r.contact.nomorWhatsapp,
            tags: r.contact.tags,
            notes: r.contact.notes,
            alamat: r.contact.alamat,
            exclude_from_metrics: Boolean(r.contact.excludeFromMetrics),
            exclude_reason: r.contact.excludeReason || null,
            profile_picture_url: r.contact.profilePictureUrl || null,
            profile_about: r.contact.profileAbout || null,
            is_verified: Boolean(r.contact.isVerified),
            verified_name: r.contact.verifiedName || null,
            verified_level: r.contact.verifiedLevel || null,
          }
          : undefined,
      }));

      return reply.send({ success: true, data });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET real-time AI Agent status & diagnosis for conversation
  fastify.get('/:id/ai-status', async (
    req: FastifyRequest<{
      Params: { id: string };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const conv = convRows[0];
      if (!conv) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const aiCfg = await runWithCompany(companyId, () => getAiAgentConfig());
      const isGroup = Boolean(conv.isGroup || conv.externalThreadId?.toLowerCase().endsWith('@g.us'));
      const isExcluded = Boolean(conv.excludeFromMetrics);
      const isAssigned = Boolean(conv.assignedAgentId);
      const isEscalated = Boolean(conv.escalatedAt || isAssigned);

      let status:
        | 'ACTIVE'
        | 'ESCALATED'
        | 'DISABLED'
        | 'AUTO_REPLY_OFF'
        | 'CHANNEL_EXCLUDED'
        | 'SESSION_EXCLUDED'
        | 'SCOPE_EXCLUDED'
        | 'NON_PENILAIAN_EXCLUDED' = 'ACTIVE';
      let statusLabel = 'AI Aktif & Siap Membalas';
      let reason = 'Agent AI aktif memantau dan siap menjawab pesan masuk.';

      const channel = String(conv.channel || 'WHATSAPP').toUpperCase();
      const channels = Array.isArray(aiCfg.dmChannels) ? aiCfg.dmChannels : [...AI_DM_CHANNELS];
      const sessions = Array.isArray(aiCfg.dmWahaSessions) ? aiCfg.dmWahaSessions : [];
      const scope = aiCfg.dmScope || 'PERSONAL';

      if (!aiCfg.enabled) {
        status = 'DISABLED';
        statusLabel = 'AI Nonaktif Global';
        reason = 'Agent AI dimatikan di menu Pengaturan Agent AI.';
      } else if (!aiCfg.autoReplyDm) {
        status = 'AUTO_REPLY_OFF';
        statusLabel = 'Balas Chat Otomatis Nonaktif';
        reason = 'Fitur "Balas pesan obrolan & chat masuk secara otomatis" dimatikan di Pengaturan AI.';
      } else if (isEscalated) {
        status = 'ESCALATED';
        if (conv.assignedAgentName) {
          statusLabel = `AI Dijeda (Staf: ${conv.assignedAgentName})`;
          reason = `Obrolan ini sedang ditangani oleh staf ${conv.assignedAgentName}. Balasan AI dijeda agar tidak tumpang tindih dengan agen manusia.`;
        } else {
          statusLabel = 'AI Dijeda (Eskalasi CS)';
          reason = conv.escalationReason
            ? `Obrolan ini telah dieskalasi ke tim CS: ${conv.escalationReason}. Balasan AI dijeda agar tidak tumpang tindih dengan agen manusia.`
            : 'Obrolan ini telah dieskalasi ke antrean CS. Balasan AI dijeda agar tidak tumpang tindih dengan agen manusia.';
        }
      } else if (isExcluded && aiCfg.replyToNonPenilaian === false) {
        status = 'NON_PENILAIAN_EXCLUDED';
        statusLabel = 'Non-Penilaian Dikecualikan';
        reason = 'Obrolan kontak berstatus Non-Penilaian diatur untuk tidak dibalas oleh AI.';
      } else if (!channels.includes(channel)) {
        status = 'CHANNEL_EXCLUDED';
        statusLabel = `Kanal ${channel} Dikecualikan`;
        reason = `Kanal ${channel} tidak dicentang pada daftar kanal balasan di Pengaturan AI.`;
      } else if (
        channel === 'WHATSAPP' &&
        sessions.length > 0 &&
        (!conv.wahaSession || !sessions.some((s) => s.toLowerCase() === conv.wahaSession?.toLowerCase()))
      ) {
        status = 'SESSION_EXCLUDED';
        statusLabel = `Sesi ${conv.wahaSession || 'N/A'} Dikecualikan`;
        reason = `Sesi WhatsApp "${conv.wahaSession || 'N/A'}" tidak dicentang di daftar sesi cakupan AI.`;
      } else if (isGroup && scope === 'PERSONAL') {
        status = 'SCOPE_EXCLUDED';
        statusLabel = 'Grup Dikecualikan';
        reason = 'Cakupan AI disetel hanya untuk percakapan personal (chat personal saja).';
      } else if (!isGroup && scope === 'GROUP') {
        status = 'SCOPE_EXCLUDED';
        statusLabel = 'Personal Dikecualikan';
        reason = 'Cakupan AI disetel hanya untuk grup WhatsApp.';
      }

      return reply.send({
        success: true,
        data: {
          conversationId: conv.id,
          status,
          statusLabel,
          reason,
          isEligible: status === 'ACTIVE',
          isEscalated,
          assignedAgentId: conv.assignedAgentId || null,
          assignedAgentName: conv.assignedAgentName || null,
          escalatedAt: conv.escalatedAt ? conv.escalatedAt.toISOString() : null,
          escalationReason: conv.escalationReason || null,
          escalationSummary: conv.escalationSummary || null,
          aiName: aiCfg.name,
          provider: aiCfg.provider,
          model: aiCfg.model,
          channel: conv.channel,
          wahaSession: conv.wahaSession || null,
          isGroup,
          excludeFromMetrics: isExcluded,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET messages for conversation (supports optional ?limit=80&before=<ISO> pagination)
  fastify.get('/:id/messages', async (
    req: FastifyRequest<{
      Params: { id: string };
      Querystring: {
        markRead?: string;
        forceSeen?: string;
        limit?: string;
        before?: string;
        aroundMessageId?: string;
      };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const parsedLimit = req.query?.limit ? Number(req.query.limit) : 0;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 200) : 0;
      const beforeRaw = req.query?.before ? String(req.query.before).trim() : '';
      const beforeDate = beforeRaw ? new Date(beforeRaw) : null;
      const hasValidBefore = Boolean(beforeDate && !Number.isNaN(beforeDate.getTime()));
      const aroundMessageId = req.query?.aroundMessageId ? String(req.query.aroundMessageId).trim() : '';

      let messages: (typeof chatMessages.$inferSelect)[];
      let hasMore = false;
      if (aroundMessageId) {
        const [targetMsg] = await db
          .select()
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, aroundMessageId),
              eq(chatMessages.conversationId, req.params.id),
              eq(chatMessages.companyId, companyId)
            )
          )
          .limit(1);

        if (targetMsg) {
          const olderDesc = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.conversationId, req.params.id),
                eq(chatMessages.companyId, companyId),
                lte(chatMessages.createdAt, targetMsg.createdAt)
              )
            )
            .orderBy(desc(chatMessages.createdAt))
            .limit(31);
          hasMore = olderDesc.length > 30;
          const olderAsc = olderDesc.slice(0, 30).reverse();

          const newerAsc = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.conversationId, req.params.id),
                eq(chatMessages.companyId, companyId),
                gt(chatMessages.createdAt, targetMsg.createdAt)
              )
            )
            .orderBy(asc(chatMessages.createdAt))
            .limit(50);

          const seenIds = new Set<string>();
          messages = [];
          for (const item of [...olderAsc, ...newerAsc]) {
            if (!seenIds.has(item.id)) {
              seenIds.add(item.id);
              messages.push(item);
            }
          }
        } else {
          messages = [];
        }
      } else if (limit > 0) {
        const rowsDesc = await db
          .select()
          .from(chatMessages)
          .where(
            hasValidBefore
              ? and(
                eq(chatMessages.conversationId, req.params.id),
                eq(chatMessages.companyId, companyId),
                lt(chatMessages.createdAt, beforeDate!)
              )
              : and(eq(chatMessages.conversationId, req.params.id), eq(chatMessages.companyId, companyId))
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(limit + 1);
        hasMore = rowsDesc.length > limit;
        messages = rowsDesc.slice(0, limit).reverse();
      } else {
        messages = await db
          .select()
          .from(chatMessages)
          .where(and(eq(chatMessages.conversationId, req.params.id), eq(chatMessages.companyId, companyId)))
          .orderBy(asc(chatMessages.createdAt));
      }

      const shouldMarkRead =
        req.query?.markRead !== 'false' && req.query?.markRead !== '0';
      if (shouldMarkRead) {
        const convRows = await db
          .select({ conv: conversations, contact: contacts })
          .from(conversations)
          .leftJoin(contacts, eq(conversations.contactId, contacts.id))
          .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
          .limit(1);
        const row = convRows[0];
        if (row?.conv) {
          if ((row.conv.unreadCount ?? 0) > 0) {
            await db
              .update(conversations)
              .set({ unreadCount: 0 })
              .where(
                and(
                  eq(conversations.id, req.params.id),
                  eq(conversations.companyId, companyId),
                  gt(conversations.unreadCount, 0)
                )
              );
            liveEvents.emit('conversations:update', {
              conversationId: req.params.id,
              unreadReset: true,
            }, companyId);
          }
          if (row.contact) {
            void markWhatsAppConversationSeen(
              row.conv,
              row.contact,
              messages,
              req.query?.forceSeen === '1'
            ).catch(() => { });
            void syncRecentWhatsAppChatMessages(row.conv, row.contact).catch(() => { });
            const presenceJid =
              row.conv.externalThreadId?.trim() ||
              (row.contact.nomorWhatsapp ? toWahaChatId(row.contact.nomorWhatsapp) : '');
            if (presenceJid && (row.conv.channel || 'WHATSAPP').toUpperCase() === 'WHATSAPP') {
              void wahaService
                .resolveSessionPrivacy(row.conv.wahaSession, row.conv.companyId)
                .then((privacyRule) => {
                  if (privacyRule.sendOnlinePresence) {
                    return wahaService.subscribeChatPresence(presenceJid, row.conv.wahaSession || undefined);
                  }
                })
                .catch(() => { });
            }
          }
        }
      }

      const mentionMap = await resolveMessageMentions({
        companyId,
        messages,
      });

      const senderPhones = Array.from(
        new Set(
          messages
            .filter((m) => m.direction === 'INBOUND' && m.senderPhone)
            .map((m) => normalizePhoneNumber(m.senderPhone!))
            .filter(Boolean)
        )
      );
      const avatarByPhone = new Map<string, string>();
      if (senderPhones.length > 0) {
        const phoneVariants = Array.from(
          new Set(
            senderPhones.flatMap((p) => [p, `+${p}`, p.startsWith('62') ? `0${p.slice(2)}` : ''].filter(Boolean))
          )
        );
        const senderContactRows = await db
          .select({
            nomorWhatsapp: contacts.nomorWhatsapp,
            profilePictureUrl: contacts.profilePictureUrl,
          })
          .from(contacts)
          .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, phoneVariants)));
        for (const sc of senderContactRows) {
          if (sc.nomorWhatsapp && sc.profilePictureUrl) {
            avatarByPhone.set(normalizePhoneNumber(sc.nomorWhatsapp), sc.profilePictureUrl);
          }
        }
      }

      const enriched = messages.map((m) => {
        const mentioned = mentionMap.get(m.id);
        const normSenderPhone = m.senderPhone ? normalizePhoneNumber(m.senderPhone) : '';
        const senderAvatarUrl =
          m.direction === 'INBOUND' && normSenderPhone ? avatarByPhone.get(normSenderPhone) || null : null;
        return {
          ...m,
          ...(mentioned && mentioned.length > 0 ? { mentionedContacts: mentioned } : {}),
          ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
        };
      });

      return reply.send({ success: true, data: enriched, hasMore });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET search messages inside a specific conversation
  fastify.get('/:id/messages/search', async (
    req: FastifyRequest<{
      Params: { id: string };
      Querystring: { q?: string; limit?: string };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const query = String(req.query?.q || '').trim();
      if (!query) {
        return reply.send({ success: true, data: { items: [], total: 0 } });
      }
      const parsedLimit = req.query?.limit ? Number(req.query.limit) : 100;
      const limit =
        Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(Math.floor(parsedLimit), 100)
          : 100;
      const pattern = `%${escapeLikePattern(query)}%`;

      const rows = await db
        .select({
          id: chatMessages.id,
          body: chatMessages.body,
          mediaName: chatMessages.mediaName,
          senderName: chatMessages.senderName,
          direction: chatMessages.direction,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.conversationId, req.params.id),
            eq(chatMessages.companyId, companyId),
            or(
              ilike(chatMessages.body, pattern),
              ilike(chatMessages.mediaName, pattern),
              ilike(chatMessages.senderName, pattern)
            )
          )
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(limit);

      return reply.send({
        success: true,
        data: {
          items: rows,
          total: rows.length,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST sync older/historical messages from WAHA for a conversation
  fastify.post('/:id/sync-history', async (
    req: FastifyRequest<{ Params: { id: string }; Body: { offset?: number; limit?: number } }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const row = convRows[0];
      if (!row?.conv || !row.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }
      if ((row.conv.channel || 'WHATSAPP').toUpperCase() !== 'WHATSAPP') {
        return reply.send({
          success: true,
          data: { inserted: 0, acksUpdated: 0, fetchedCount: 0, hasMoreOnWaha: false },
        });
      }
      const limit = Math.min(Math.max(Number(req.body?.limit || 50), 1), 100);
      const offset = Math.max(Number(req.body?.offset || 0), 0);
      const result = await syncRecentWhatsAppChatMessages(row.conv, row.contact, {
        force: true,
        limit,
        offset,
      });
      return reply.send({
        success: true,
        data: {
          ...result,
          hasMoreOnWaha: result.fetchedCount >= limit,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET conversation participants (especially for WhatsApp group chats)
  fastify.get('/:id/participants', async (
    req: FastifyRequest<{
      Params: { id: string };
      Querystring: { sync?: string };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const row = convRows[0];
      if (!row?.conv) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const groupJid = row.conv.externalThreadId?.toLowerCase().endsWith('@g.us')
        ? row.conv.externalThreadId.trim()
        : null;
      const isGroup = Boolean(row.conv.isGroup || groupJid);

      const msgRows = await db
        .select({
          senderJid: chatMessages.senderJid,
          senderPhone: chatMessages.senderPhone,
          senderName: chatMessages.senderName,
          direction: chatMessages.direction,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(eq(chatMessages.conversationId, row.conv.id))
        .orderBy(asc(chatMessages.createdAt));

      interface ParticipantEntry {
        jid: string;
        phone: string | null;
        name: string | null;
        contactId: string | null;
        contactName: string | null;
        avatarUrl?: string | null;
        role: 'superadmin' | 'admin' | 'member';
        messageCount: number;
        lastMessageAt: string | null;
        inGroup: boolean;
      }

      const byKey = new Map<string, ParticipantEntry>();
      const makeKey = (jid?: string | null, phone?: string | null, name?: string | null) => {
        if (phone) return `p:${normalizePhoneNumber(phone)}`;
        if (jid) return `j:${jid.toLowerCase()}`;
        return `n:${String(name || 'unknown').toLowerCase()}`;
      };

      for (const m of msgRows) {
        if (m.direction !== 'INBOUND') continue;
        if (!m.senderJid && !m.senderPhone && !m.senderName) continue;
        const phone = m.senderPhone ? normalizePhoneNumber(m.senderPhone) : null;
        const jid = m.senderJid || (phone ? `${phone}@c.us` : m.senderName || 'unknown');
        const key = makeKey(jid, phone, m.senderName);
        const prev = byKey.get(key);
        const iso = m.createdAt ? new Date(m.createdAt).toISOString() : null;
        if (!prev) {
          byKey.set(key, {
            jid,
            phone,
            name: m.senderName || (phone ? `+${phone}` : fromWahaChatId(jid)),
            contactId: null,
            contactName: null,
            role: 'member',
            messageCount: 1,
            lastMessageAt: iso,
            inGroup: true,
          });
        } else {
          byKey.set(key, {
            ...prev,
            name: m.senderName || prev.name,
            phone: phone || prev.phone,
            messageCount: prev.messageCount + 1,
            lastMessageAt: iso || prev.lastMessageAt,
          });
        }
      }

      let groupName: string | null = row.conv.contextTitle || row.contact?.namaLengkap || null;
      let syncError: string | null = null;
      if (isGroup && groupJid && req.query?.sync !== 'false') {
        try {
          const grpInfo = await wahaService.getGroupInfo(groupJid, row.conv.wahaSession || undefined);
          if (grpInfo) {
            if (grpInfo.subject) {
              groupName = grpInfo.subject;
              if (
                (!row.conv.contextTitle || /^Grup (WhatsApp|\d+)/i.test(row.conv.contextTitle)) &&
                row.conv.contextTitle !== grpInfo.subject
              ) {
                await db
                  .update(conversations)
                  .set({ contextTitle: grpInfo.subject, pushName: grpInfo.subject, updatedAt: new Date() })
                  .where(eq(conversations.id, row.conv.id))
                  .catch(() => { });
              }
            }
            for (const gp of grpInfo.participants) {
              const key = makeKey(gp.jid, gp.phone, gp.name);
              const prev = byKey.get(key);
              if (!prev) {
                byKey.set(key, {
                  jid: gp.jid,
                  phone: gp.phone,
                  name: gp.name || (gp.phone ? `+${gp.phone}` : fromWahaChatId(gp.jid)),
                  contactId: null,
                  contactName: null,
                  role: gp.role,
                  messageCount: 0,
                  lastMessageAt: null,
                  inGroup: true,
                });
              } else {
                byKey.set(key, {
                  ...prev,
                  role: gp.role !== 'member' ? gp.role : prev.role,
                  name: prev.name || gp.name,
                  phone: prev.phone || gp.phone,
                  inGroup: true,
                });
              }
            }
          }
        } catch (err: any) {
          syncError = err?.message || 'Gagal sinkronisasi anggota grup dari WAHA';
        }
      }

      // Enrich with CRM contacts when phone numbers match across common formats
      const phones = Array.from(
        new Set(Array.from(byKey.values()).map((x) => x.phone).filter(Boolean) as string[])
      );
      if (phones.length > 0) {
        const phoneVariants = Array.from(
          new Set(
            phones.flatMap((p) => [p, `+${p}`, p.startsWith('62') ? `0${p.slice(2)}` : ''].filter(Boolean))
          )
        );
        const matchedContacts = await db
          .select({
            id: contacts.id,
            namaLengkap: contacts.namaLengkap,
            nomorWhatsapp: contacts.nomorWhatsapp,
            profilePictureUrl: contacts.profilePictureUrl,
          })
          .from(contacts)
          .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, phoneVariants)));
        const contactByPhone = new Map(
          matchedContacts
            .filter((c) => Boolean(c.nomorWhatsapp))
            .map((c) => [normalizePhoneNumber(c.nomorWhatsapp!), c])
        );
        for (const [key, entry] of byKey.entries()) {
          if (entry.phone && contactByPhone.has(entry.phone)) {
            const matched = contactByPhone.get(entry.phone)!;
            byKey.set(key, {
              ...entry,
              contactId: matched.id,
              contactName: matched.namaLengkap,
              avatarUrl: matched.profilePictureUrl || entry.avatarUrl || null,
            });
          }
        }
      }

      // Enrich remaining participants (e.g. @lid JIDs without phone numbers) via contactIdentities
      const unmatchedJids = Array.from(
        new Set(
          Array.from(byKey.values())
            .filter((x) => !x.contactId && x.jid && x.jid.includes('@'))
            .map((x) => x.jid)
        )
      );
      if (unmatchedJids.length > 0) {
        const idRows = await db
          .select({
            externalId: contactIdentities.externalId,
            contactId: contactIdentities.contactId,
          })
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.companyId, companyId),
              eq(contactIdentities.channel, 'WHATSAPP'),
              inArray(contactIdentities.externalId, unmatchedJids)
            )
          );
        const linkedContactIds = Array.from(new Set(idRows.map((r) => r.contactId)));
        if (linkedContactIds.length > 0) {
          const linkedContacts = await db
            .select({
              id: contacts.id,
              namaLengkap: contacts.namaLengkap,
              nomorWhatsapp: contacts.nomorWhatsapp,
              profilePictureUrl: contacts.profilePictureUrl,
            })
            .from(contacts)
            .where(and(eq(contacts.companyId, companyId), inArray(contacts.id, linkedContactIds)));
          const linkedById = new Map(linkedContacts.map((c) => [c.id, c]));
          const contactByJid = new Map(
            idRows
              .map((r) => [r.externalId.toLowerCase(), linkedById.get(r.contactId)] as const)
              .filter(
                (pair): pair is readonly [string, (typeof linkedContacts)[number]] => Boolean(pair[1])
              )
          );
          for (const [key, entry] of byKey.entries()) {
            if (entry.contactId) continue;
            const matched = contactByJid.get(entry.jid.toLowerCase());
            if (matched) {
              byKey.set(key, {
                ...entry,
                contactId: matched.id,
                contactName: matched.namaLengkap,
                phone:
                  entry.phone ||
                  (matched.nomorWhatsapp ? normalizePhoneNumber(matched.nomorWhatsapp) : null),
                avatarUrl: matched.profilePictureUrl || entry.avatarUrl || null,
              });
            }
          }
        }
      }

      if (req.query?.sync !== 'false') {
        const missingAvatarParticipants = Array.from(byKey.values())
          .filter((p) => Boolean(p.contactId && !p.avatarUrl && (p.phone || p.jid.includes('@'))))
          .slice(0, 10);
        if (missingAvatarParticipants.length > 0) {
          void Promise.all(
            missingAvatarParticipants.map((p) =>
              syncWhatsAppProfile({
                companyId,
                contactId: p.contactId!,
                jid: p.phone ? `${p.phone}@c.us` : p.jid,
                session: row.conv.wahaSession,
                isGroup: false,
              }).catch(() => { })
            )
          );
        }
      }

      if (isGroup && groupJid && row.contact) {
        void syncWhatsAppProfile({
          companyId,
          contactId: row.contact.id,
          jid: groupJid,
          session: row.conv.wahaSession,
          isGroup: true,
        }).catch(() => { });
      }

      const participants = Array.from(byKey.values()).sort((a, b) => {
        if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount;
        const roleRank = { superadmin: 3, admin: 2, member: 1 };
        if (roleRank[b.role] !== roleRank[a.role]) return roleRank[b.role] - roleRank[a.role];
        return (a.contactName || a.name || a.jid).localeCompare(b.contactName || b.name || b.jid);
      });

      return reply.send({
        success: true,
        data: {
          isGroup,
          groupJid,
          groupName,
          participants,
          syncError,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST force-refresh WhatsApp profile (name, about & photo) of the contact or group in this conversation
  fastify.post('/:id/sync-profile', async (
    req: FastifyRequest<{ Params: { id: string }; Body: { session?: string } }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const row = convRows[0];
      if (!row?.conv || !row.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }
      if (((row.conv.channel || 'WHATSAPP').toUpperCase()) !== 'WHATSAPP') {
        return reply.send({ success: true, data: { updated: false, skipped: true } });
      }

      const groupJid = row.conv.externalThreadId?.toLowerCase().endsWith('@g.us')
        ? row.conv.externalThreadId.trim()
        : null;
      const isGroup = Boolean(row.conv.isGroup || groupJid);
      const targetJid = groupJid || (await resolveWhatsAppTarget(row.conv, row.contact));
      if (!targetJid) {
        return reply.status(422).send({
          success: false,
          error: 'Nomor WhatsApp kontak belum diketahui sehingga profil tidak dapat diambil',
        });
      }

      const session = req.body?.session?.trim() || row.conv.wahaSession || undefined;
      const synced = await syncWhatsAppProfile({
        companyId,
        contactId: row.contact.id,
        jid: targetJid,
        session,
        isGroup,
        force: true,
      });
      void syncRecentWhatsAppChatMessages(row.conv, row.contact, { force: true }).catch(() => { });
      return reply.send({
        success: true,
        data: {
          updated: synced.updated,
          name: synced.name,
          profile_picture_url: synced.profilePictureUrl,
          profile_about: synced.profileAbout,
          is_verified: synced.isVerified,
          verified_name: synced.verifiedName,
          verified_level: synced.verifiedLevel,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST mark conversation as read & send WhatsApp seen receipt
  fastify.post('/:id/read', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const row = convRows[0];
      if (!row?.conv || !row.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      await db
        .update(conversations)
        .set({ unreadCount: 0 })
        .where(eq(conversations.id, row.conv.id));

      const messages = await db
        .select()
        .from(chatMessages)
        .where(and(eq(chatMessages.conversationId, row.conv.id), eq(chatMessages.companyId, companyId)))
        .orderBy(asc(chatMessages.createdAt));
      const seenRes = await markWhatsAppConversationSeen(row.conv, row.contact, messages, true);

      liveEvents.emit('conversations:update', {
        conversationId: row.conv.id,
        unreadReset: true,
      }, companyId);

      return reply.send({ success: true, data: seenRes });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST send typing status (startTyping / stopTyping) via WAHA
  fastify.post('/:id/typing', async (
    req: FastifyRequest<{
      Params: { id: string };
      Body: { typing?: boolean; session?: string };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const row = convRows[0];
      if (!row?.conv || !row.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }
      if (((row.conv.channel || 'WHATSAPP').toUpperCase()) !== 'WHATSAPP') {
        return reply.send({ success: true, skipped: true });
      }
      const targetWa = await resolveWhatsAppTarget(row.conv, row.contact);
      if (!targetWa) {
        return reply.send({ success: false, skipped: true });
      }
      const targetSession = req.body?.session?.trim() || row.conv.wahaSession || undefined;
      const privacy = await wahaService.resolveSessionPrivacy(targetSession, companyId);
      if (!privacy.sendOnlinePresence) {
        return reply.send({ success: true, skippedByPrivacy: true });
      }
      const res = await wahaService.setTyping(targetWa, Boolean(req.body?.typing), targetSession);
      return reply.send({ success: res.success, error: res.error });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST open or create a conversation for a contact or direct phone number
  fastify.post('/open', async (req: FastifyRequest<{
    Body: { contactId?: string; phone?: string; name?: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const contactId = String(req.body?.contactId || '').trim();
      const rawPhone = String(req.body?.phone || '').trim();
      const customName = String(req.body?.name || '').trim();

      if (!contactId && !rawPhone) {
        return reply.status(400).send({ success: false, error: 'contactId atau nomor telepon WhatsApp wajib diisi' });
      }

      let contact: typeof contacts.$inferSelect | undefined;
      const now = new Date();

      if (contactId) {
        const contactRows = await db
          .select()
          .from(contacts)
          .where(and(eq(contacts.id, contactId), eq(contacts.companyId, companyId)));
        contact = contactRows[0];
      } else if (rawPhone) {
        const normalized = normalizePhoneNumber(rawPhone) || rawPhone.replace(/\D/g, '');
        if (!normalized) {
          return reply.status(400).send({ success: false, error: 'Format nomor WhatsApp tidak valid' });
        }
        const phoneVariants = Array.from(
          new Set([
            normalized,
            `+${normalized}`,
            normalized.startsWith('62') ? `0${normalized.slice(2)}` : '',
          ].filter(Boolean))
        );
        const contactRows = await db
          .select()
          .from(contacts)
          .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, phoneVariants)))
          .limit(1);
        if (contactRows[0]) {
          contact = contactRows[0];
        } else {
          try {
            await licenseService.assertQuota('contacts', 1, companyId);
          } catch (qErr: any) {
            return reply.status(qErr?.statusCode || 403).send({
              success: false,
              code: qErr?.code,
              error: qErr.message,
            });
          }
          const newId = crypto.randomUUID();
          const displayName = customName || `Kontak +${normalized}`;
          const [inserted] = await db
            .insert(contacts)
            .values({
              id: newId,
              companyId,
              namaLengkap: displayName,
              nomorWhatsapp: normalized,
              tags: 'Chat Baru',
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          contact = inserted;
        }
      }

      if (!contact) {
        return reply.status(404).send({ success: false, error: 'Kontak tidak ditemukan' });
      }

      const existingRows = await db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.companyId, companyId),
            eq(conversations.contactId, contact.id),
            eq(conversations.channel, 'WHATSAPP')
          )
        )
        .orderBy(desc(conversations.updatedAt));

      const requestedSession = req.body?.session?.trim() || null;
      const matchedExisting = selectWhatsAppConversationForSession(existingRows, requestedSession);
      const targetSession = requestedSession || matchedExisting?.wahaSession || null;

      let convRow: typeof conversations.$inferSelect;

      if (matchedExisting) {
        const isReopeningFromResolved = matchedExisting.status === 'RESOLVED';
        const updated = await db
          .update(conversations)
          .set({
            status: 'OPEN',
            sessionStartedAt: isReopeningFromResolved
              ? now
              : matchedExisting.sessionStartedAt || matchedExisting.firstInboundAt || matchedExisting.createdAt,
            resolvedAt: null,
            wahaSession: targetSession,
            updatedAt: now,
          })
          .where(eq(conversations.id, matchedExisting.id))
          .returning();
        convRow = updated[0];
        liveEvents.emit('conversations:update', { conversationId: matchedExisting.id }, companyId);
      } else {
        try {
          const created = await db
            .insert(conversations)
            .values({
              id: crypto.randomUUID(),
              companyId,
              contactId: contact.id,
              channel: 'WHATSAPP',
              status: 'OPEN',
              excludeFromMetrics: Boolean(contact.excludeFromMetrics),
              excludeReason: contact.excludeFromMetrics ? (contact.excludeReason || 'Bukan Customer') : null,
              sessionStartedAt: now,
              wahaSession: targetSession,
              unreadCount: 0,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          convRow = created[0];
        } catch (convErr: any) {
          const code = String(convErr?.code || convErr?.cause?.code || '');
          if (code !== '23505') throw convErr;
          const retryRows = await db
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.companyId, companyId),
                eq(conversations.contactId, contact.id),
                eq(conversations.channel, 'WHATSAPP')
              )
            )
            .orderBy(desc(conversations.updatedAt));
          const winner = selectWhatsAppConversationForSession(retryRows, requestedSession) || retryRows[0];
          if (!winner) throw convErr;
          convRow = winner;
        }
        liveEvents.emit('conversations:update', { conversationId: convRow.id }, companyId);
      }

      const profileTargetJid = convRow.externalThreadId?.toLowerCase().endsWith('@g.us')
        ? convRow.externalThreadId.trim()
        : contact.nomorWhatsapp
          ? `${normalizePhoneNumber(contact.nomorWhatsapp) || contact.nomorWhatsapp.replace(/\D/g, '')}@c.us`
          : null;
      if (profileTargetJid) {
        void syncWhatsAppProfile({
          companyId,
          contactId: contact.id,
          jid: profileTargetJid,
          session: convRow.wahaSession,
          isGroup: Boolean(convRow.isGroup),
        }).catch(() => { });
      }

      const formatted = {
        ...convRow,
        contact: {
          id: contact.id,
          nama_lengkap: contact.namaLengkap,
          nama_panggilan: contact.namaPanggilan,
          tanggal_lahir: contact.tanggalLahir,
          nomor_whatsapp: contact.nomorWhatsapp,
          tags: contact.tags,
          notes: contact.notes,
          alamat: contact.alamat,
          exclude_from_metrics: Boolean(contact.excludeFromMetrics),
          exclude_reason: contact.excludeReason || null,
          profile_picture_url: contact.profilePictureUrl || null,
          profile_about: contact.profileAbout || null,
          is_verified: Boolean(contact.isVerified),
          verified_name: contact.verifiedName || null,
          verified_level: contact.verifiedLevel || null,
        },
      };

      return reply.send({ success: true, data: formatted });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // PATCH update conversation metadata (status, labels, channelDisplayName, excludeFromMetrics, wahaSession, contact notes/tags)
  fastify.patch('/:id', async (req: FastifyRequest<{
    Params: { id: string };
    Body: {
      status?: string;
      labels?: string | null;
      channelDisplayName?: string | null;
      excludeFromMetrics?: boolean;
      excludeReason?: string | null;
      applyToContact?: boolean;
      wahaSession?: string | null;
      contactNotes?: string | null;
      contactTags?: string | null;
      assignedAgentId?: string | null;
      sendCsat?: boolean;
      baseUrl?: string;
      resetEscalation?: boolean;
      pauseAi?: boolean;
      escalateReason?: string | null;
    };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)));
      const existing = convRows[0];
      if (!existing) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const alreadyExcluded = Boolean(existing.excludeFromMetrics || existing.isGroup);
      const stayingExcluded = alreadyExcluded && req.body?.excludeFromMetrics !== false;
      if (
        stayingExcluded &&
        (req.body?.status !== undefined ||
          req.body?.assignedAgentId !== undefined ||
          req.body?.sendCsat === true)
      ) {
        return reply.status(400).send({
          success: false,
          error: 'Obrolan Non-Penilaian/Grup tidak menggunakan Status, Penugasan CS, atau survei CSAT.',
        });
      }

      const now = new Date();
      const convUpdate: any = { updatedAt: now };

      if (req.body?.resetEscalation === true) {
        convUpdate.escalatedAt = null;
        convUpdate.escalationReason = null;
        convUpdate.escalationSummary = null;
        convUpdate.assignedAgentId = null;
        convUpdate.assignedAgentName = null;
      } else if (req.body?.pauseAi === true) {
        convUpdate.escalatedAt = now;
        convUpdate.escalationReason = req.body.escalateReason || 'Dijeda manual oleh staf';
      }

      if (req.body?.status !== undefined) {
        const nextStatus = String(req.body.status).toUpperCase().trim();
        if (!VALID_STATUSES.has(nextStatus)) {
          return reply.status(400).send({ success: false, error: 'Status percakapan tidak valid' });
        }
        convUpdate.status = nextStatus;
        if (nextStatus === 'RESOLVED') {
          convUpdate.resolvedAt = existing.status === 'RESOLVED' ? (existing.resolvedAt || now) : now;
          convUpdate.escalatedAt = null;
          convUpdate.escalationReason = null;
          convUpdate.escalationSummary = null;
          if (req.body?.assignedAgentId === undefined) {
            convUpdate.assignedAgentId = null;
            convUpdate.assignedAgentName = null;
          }
          if (!existing.sessionStartedAt) {
            convUpdate.sessionStartedAt = existing.firstInboundAt || existing.createdAt;
          }
        } else {
          convUpdate.resolvedAt = null;
          if (existing.status === 'RESOLVED') {
            convUpdate.sessionStartedAt = now;
          }
        }
      }

      if (req.body?.labels !== undefined) {
        convUpdate.labels = req.body.labels ? String(req.body.labels).trim() || null : null;
        if (existing.channel === 'WHATSAPP') {
          let targetChat = existing.externalThreadId;
          if (!targetChat && existing.contactId) {
            const cRows = await db
              .select({ nomorWhatsapp: contacts.nomorWhatsapp })
              .from(contacts)
              .where(eq(contacts.id, existing.contactId))
              .limit(1);
            targetChat = cRows[0]?.nomorWhatsapp || null;
          }
          if (targetChat) {
            const labelList = convUpdate.labels
              ? convUpdate.labels.split(',').map((x: string) => x.trim()).filter(Boolean)
              : [];
            wahaService
              .syncChatLabels(targetChat, labelList, convUpdate.wahaSession || existing.wahaSession || undefined)
              .catch((err) => {
                console.warn('[WahaService] syncChatLabels background error:', err?.message);
              });
          }
        }
      }

      if (req.body?.channelDisplayName !== undefined) {
        convUpdate.channelDisplayName = req.body.channelDisplayName
          ? String(req.body.channelDisplayName).trim() || null
          : null;
      }

      if (typeof req.body?.excludeFromMetrics === 'boolean') {
        convUpdate.excludeFromMetrics = req.body.excludeFromMetrics;
        if (req.body.excludeFromMetrics) {
          convUpdate.excludeReason = req.body.excludeReason !== undefined
            ? (req.body.excludeReason ? String(req.body.excludeReason).trim() || 'Bukan Customer' : 'Bukan Customer')
            : (existing.excludeReason || (existing.isGroup ? 'Grup WhatsApp' : 'Bukan Customer'));
          convUpdate.assignedAgentId = null;
          convUpdate.assignedAgentName = null;
        } else if (req.body.excludeReason === undefined) {
          convUpdate.excludeReason = null;
        }
      } else if (req.body?.excludeReason !== undefined) {
        convUpdate.excludeReason = req.body.excludeReason
          ? String(req.body.excludeReason).trim() || null
          : null;
      }

      if (req.body?.wahaSession !== undefined) {
        convUpdate.wahaSession = req.body.wahaSession ? String(req.body.wahaSession).trim() || null : null;
      }

      if (req.body?.assignedAgentId !== undefined) {
        const nextAgentId = req.body.assignedAgentId ? String(req.body.assignedAgentId).trim() : '';
        if (!nextAgentId) {
          convUpdate.assignedAgentId = null;
          convUpdate.assignedAgentName = null;
        } else {
          const agentRows = await db
            .select()
            .from(crmAgents)
            .where(and(eq(crmAgents.id, nextAgentId), eq(crmAgents.companyId, companyId)));
          if (!agentRows[0]) {
            return reply.status(404).send({ success: false, error: 'Agent tidak ditemukan' });
          }
          convUpdate.assignedAgentId = agentRows[0].id;
          convUpdate.assignedAgentName = agentRows[0].name;
        }
      }

      await db
        .update(conversations)
        .set(convUpdate)
        .where(eq(conversations.id, existing.id));

      // Only propagate metric exclusion to contact/other sessions if explicitly requested (applyToContact === true)
      const shouldPropagateMetricExclusion =
        (typeof req.body?.excludeFromMetrics === 'boolean' || req.body?.excludeReason !== undefined) &&
        req.body?.applyToContact === true;

      if (
        req.body?.contactNotes !== undefined ||
        req.body?.contactTags !== undefined ||
        shouldPropagateMetricExclusion
      ) {
        const contactUpdate: any = { updatedAt: now };
        if (req.body.contactNotes !== undefined) {
          contactUpdate.notes = req.body.contactNotes ? String(req.body.contactNotes).trim() || null : null;
        }
        if (req.body.contactTags !== undefined) {
          contactUpdate.tags = req.body.contactTags ? String(req.body.contactTags).trim() || null : null;
        }
        if (shouldPropagateMetricExclusion) {
          const nextExcl =
            convUpdate.excludeFromMetrics !== undefined
              ? Boolean(convUpdate.excludeFromMetrics)
              : existing.excludeFromMetrics;
          const nextReason = nextExcl
            ? (convUpdate.excludeReason !== undefined ? convUpdate.excludeReason : existing.excludeReason) ||
            (existing.isGroup ? 'Grup WhatsApp' : 'Bukan Customer')
            : null;
          contactUpdate.excludeFromMetrics = nextExcl;
          contactUpdate.excludeReason = nextReason;
          await db
            .update(conversations)
            .set({
              excludeFromMetrics: nextExcl,
              excludeReason: nextReason,
              ...(nextExcl ? { assignedAgentId: null, assignedAgentName: null } : {}),
              updatedAt: now,
            })
            .where(
              and(
                eq(conversations.companyId, companyId),
                eq(conversations.contactId, existing.contactId),
                eq(conversations.isGroup, false)
              )
            );
        }
        await db
          .update(contacts)
          .set(contactUpdate)
          .where(and(eq(contacts.id, existing.contactId), eq(contacts.companyId, companyId)));
      }

      const actor = await getCurrentAuthUser(req);
      const actorName = actor?.name || actor?.email || 'Agent';
      const statusLabelMap: Record<string, string> = {
        OPEN: 'Open',
        PENDING: 'Pending',
        RESOLVED: 'Selesai',
      };

      const activityTasks: Promise<void>[] = [];
      if (convUpdate.status && convUpdate.status !== existing.status) {
        activityTasks.push(
          recordConversationActivity({
            companyId,
            conversationId: existing.id,
            contactId: existing.contactId,
            wahaSession: convUpdate.wahaSession ?? existing.wahaSession,
            channel: existing.channel,
            actorId: actor?.id,
            actorName,
            actorRole: actor?.roleName,
            action: 'STATUS_CHANGED',
            summary: `mengubah status obrolan: ${statusLabelMap[existing.status || 'OPEN'] || existing.status} → ${statusLabelMap[convUpdate.status] || convUpdate.status}`,
            detail: { from: existing.status, to: convUpdate.status },
            createdAt: now,
          })
        );
      }
      if (convUpdate.assignedAgentId !== undefined && convUpdate.assignedAgentId !== existing.assignedAgentId) {
        activityTasks.push(
          recordConversationActivity({
            companyId,
            conversationId: existing.id,
            contactId: existing.contactId,
            wahaSession: convUpdate.wahaSession ?? existing.wahaSession,
            channel: existing.channel,
            actorId: actor?.id,
            actorName,
            actorRole: actor?.roleName,
            action: convUpdate.assignedAgentId ? 'AGENT_ASSIGNED' : 'AGENT_UNASSIGNED',
            summary: convUpdate.assignedAgentId
              ? `menugaskan obrolan ke Agent ${convUpdate.assignedAgentName}`
              : `melepas penugasan Agent (${existing.assignedAgentName || '-'})`,
            detail: {
              fromAgentId: existing.assignedAgentId,
              fromAgentName: existing.assignedAgentName,
              toAgentId: convUpdate.assignedAgentId || null,
              toAgentName: convUpdate.assignedAgentName || null,
            },
            createdAt: now,
          })
        );
      }
      if (req.body?.labels !== undefined && (convUpdate.labels || '') !== (existing.labels || '')) {
        const prevLabels: string[] = String(existing.labels || '').split(',').map((s: string) => s.trim()).filter(Boolean);
        const nextLabels: string[] = String(convUpdate.labels || '').split(',').map((s: string) => s.trim()).filter(Boolean);
        const prevSet = new Set(prevLabels.map((s: string) => s.toLowerCase()));
        const nextSet = new Set(nextLabels.map((s: string) => s.toLowerCase()));
        const added = nextLabels.filter((s: string) => !prevSet.has(s.toLowerCase()));
        const removed = prevLabels.filter((s: string) => !nextSet.has(s.toLowerCase()));
        if (added.length > 0 || removed.length > 0) {
          const parts: string[] = [];
          if (added.length > 0) parts.push(`menambah label ${added.map((l: string) => `#${l}`).join(', ')}`);
          if (removed.length > 0) parts.push(`melepas label ${removed.map((l: string) => `#${l}`).join(', ')}`);
          activityTasks.push(
            recordConversationActivity({
              companyId,
              conversationId: existing.id,
              contactId: existing.contactId,
              wahaSession: convUpdate.wahaSession ?? existing.wahaSession,
              channel: existing.channel,
              actorId: actor?.id,
              actorName,
              actorRole: actor?.roleName,
              action: 'LABELS_UPDATED',
              summary: parts.join(' & '),
              detail: { added, removed },
              createdAt: now,
            })
          );
        }
      }
      if (req.body?.wahaSession !== undefined && (convUpdate.wahaSession || null) !== (existing.wahaSession || null)) {
        activityTasks.push(
          recordConversationActivity({
            companyId,
            conversationId: existing.id,
            contactId: existing.contactId,
            wahaSession: convUpdate.wahaSession ?? existing.wahaSession,
            channel: existing.channel,
            actorId: actor?.id,
            actorName,
            actorRole: actor?.roleName,
            action: 'SESSION_CHANGED',
            summary: `mengubah sesi WhatsApp menjadi ${convUpdate.wahaSession || 'Default'}`,
            createdAt: now,
          })
        );
      }
      if (
        typeof req.body?.excludeFromMetrics === 'boolean' &&
        convUpdate.excludeFromMetrics !== existing.excludeFromMetrics
      ) {
        activityTasks.push(
          recordConversationActivity({
            companyId,
            conversationId: existing.id,
            contactId: existing.contactId,
            wahaSession: convUpdate.wahaSession ?? existing.wahaSession,
            channel: existing.channel,
            actorId: actor?.id,
            actorName,
            actorRole: actor?.roleName,
            action: 'METRICS_EXCLUDED',
            summary: convUpdate.excludeFromMetrics
              ? `menandai obrolan sebagai Non-Penilaian (${convUpdate.excludeReason || 'Bukan Customer'})`
              : `mengaktifkan kembali penilaian SLA & CSAT`,
            createdAt: now,
          })
        );
      }
      if (activityTasks.length > 0) {
        await Promise.all(activityTasks);
      }

      liveEvents.emit('conversations:update', { conversationId: existing.id }, companyId);
      liveEvents.emit('tracking:update', { conversationId: existing.id }, companyId);

      let csatSent = false;
      let csatError: string | undefined;
      const transitioningToResolved =
        convUpdate.status === 'RESOLVED' && existing.status !== 'RESOLVED';
      if (transitioningToResolved) {
        const settings = await getSettingMap(companyId);
        const isExcluded = Boolean(
          convUpdate.excludeFromMetrics !== undefined
            ? convUpdate.excludeFromMetrics
            : existing.excludeFromMetrics || existing.isGroup
        );
        const shouldSendCsat =
          req.body?.sendCsat === true ||
          (req.body?.sendCsat !== false && settings.csat_auto_on_resolve === 'true' && !isExcluded);
        if (shouldSendCsat) {
          const contactRows = await db
            .select()
            .from(contacts)
            .where(and(eq(contacts.id, existing.contactId), eq(contacts.companyId, companyId)));
          if (contactRows[0]) {
            try {
              const refreshedConv = { ...existing, ...convUpdate };
              await sendCsatCtaForConversation(refreshedConv, contactRows[0], {
                baseUrl: req.body?.baseUrl || resolveRequestAppBaseUrl(req),
                triggerType: 'AUTO_RESOLVE',
              });
              csatSent = true;
              await recordConversationActivity({
                companyId,
                conversationId: existing.id,
                contactId: existing.contactId,
                wahaSession: refreshedConv.wahaSession,
                channel: existing.channel,
                actorId: actor?.id,
                actorName,
                actorRole: actor?.roleName,
                action: 'CSAT_SENT',
                summary: `mengirim survei CSAT otomatis setelah obrolan selesai`,
                createdAt: new Date(),
              });
            } catch (err: any) {
              csatError = err?.message || 'Gagal mengirim tautan CSAT otomatis';
              console.warn('[Conversations] Auto-CSAT send skipped:', csatError);
            }
          }
        }
      }

      return reply.send({ success: true, data: { csatSent, csatError } });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST add internal private note (not sent to WhatsApp)
  fastify.post('/:id/notes', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { body: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const body = (req.body?.body || '').trim();
      if (!body) {
        return reply.status(400).send({ success: false, error: 'Catatan tidak boleh kosong' });
      }

      const convRows = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)));
      const existing = convRows[0];
      if (!existing) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const actor = await getCurrentAuthUser(req);
      const actorName = actor?.name || actor?.email || 'Agent';
      const now = new Date();
      const inserted = await db
        .insert(chatMessages)
        .values({
          id: crypto.randomUUID(),
          companyId,
          conversationId: existing.id,
          contactId: existing.contactId,
          direction: 'OUTBOUND',
          messageType: 'NOTE',
          wahaSession: existing.wahaSession,
          senderName: actorName,
          body,
          status: 'NOTE',
          ackStatus: 0,
          createdAt: now,
        })
        .returning();

      await db
        .update(conversations)
        .set({ updatedAt: now })
        .where(eq(conversations.id, existing.id));

      liveEvents.emit('conversations:update', { conversationId: existing.id }, companyId);

      return reply.status(201).send({ success: true, data: inserted[0] });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST send CSAT rating CTA link to customer via WhatsApp
  fastify.post('/:id/csat-cta', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { session?: string; baseUrl?: string; customMessage?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convList = await db
        .select({
          conv: conversations,
          contact: contacts,
        })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)));

      const row = convList[0];
      if (!row || !row.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }
      if (row.conv.excludeFromMetrics || row.conv.isGroup) {
        return reply.status(400).send({
          success: false,
          error: 'Obrolan bertanda Non-Penilaian / Grup WhatsApp tidak dapat dikirimi survei CSAT.',
        });
      }

      const actor = await getCurrentAuthUser(req);
      const actorName = actor?.name || actor?.email || 'Agent';

      const result = await sendCsatCtaForConversation(row.conv, row.contact, {
        session: req.body?.session,
        baseUrl: req.body?.baseUrl || resolveRequestAppBaseUrl(req),
        customMessage: req.body?.customMessage,
      });

      await recordConversationActivity({
        companyId,
        conversationId: row.conv.id,
        contactId: row.conv.contactId,
        wahaSession: req.body?.session || row.conv.wahaSession,
        channel: row.conv.channel,
        actorId: actor?.id,
        actorName,
        actorRole: actor?.roleName,
        action: 'CSAT_SENT',
        summary: `mengirim survei CSAT ke pelanggan`,
      });

      return reply.status(201).send({
        success: true,
        data: result,
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST send reply message (text, media, sticker, location, shared contact, link preview, interactive buttons, or poll)
  fastify.post('/:id/messages', async (req: FastifyRequest<{
    Params: { id: string };
    Body: {
      body?: string;
      session?: string;
      mediaBase64?: string;
      mediaMimetype?: string;
      mediaName?: string;
      mediaUrl?: string;
      replyToMessageId?: string;
      mentions?: string[];
      isForwarded?: boolean;
      forwardedFromSender?: string;
      forwardedFromChannel?: string;
      messageKind?: OutboundMessageKind;
      asDocument?: boolean;
      isHd?: boolean;
      linkPreview?: OutboundLinkPreviewPayload;
      interactiveButtons?: OutboundButtonsPayload;
      poll?: OutboundPollPayload;
      location?: WahaLocationData;
      sharedContacts?: Array<{
        fullName: string;
        phoneNumber: string;
        organization?: string;
        email?: string;
      }>;
    };
  }>, reply: FastifyReply) => {
    try {
      let bodyText = (req.body?.body || '').trim();
      const {
        session,
        mediaBase64,
        mediaMimetype,
        mediaName,
        mediaUrl,
        replyToMessageId,
        mentions,
        isForwarded,
        forwardedFromSender,
        forwardedFromChannel,
        messageKind,
        asDocument,
        isHd,
        linkPreview,
        interactiveButtons,
        poll,
        location,
        sharedContacts,
      } = req.body || {};

      const currentUser = await getCurrentAuthUser(req);
      const currentAgentName = currentUser?.name || 'Tim CS';

      const inferredKind: OutboundMessageKind =
        messageKind ||
        (linkPreview
          ? 'LINK_PREVIEW'
          : interactiveButtons
            ? 'BUTTONS'
            : poll
              ? 'POLL'
              : location
                ? 'LOCATION'
                : Array.isArray(sharedContacts) && sharedContacts.length > 0
                  ? 'CONTACT'
                  : mediaBase64 || mediaUrl
                    ? 'MEDIA'
                    : 'TEXT');

      if (inferredKind === 'LINK_PREVIEW') {
        const rawUrl = String(linkPreview?.url || '').trim();
        if (!/^https?:\/\/\S+$/i.test(rawUrl)) {
          return reply.status(400).send({
            success: false,
            error: 'URL tautan wajib valid dan diawali http:// atau https://',
          });
        }
      } else if (inferredKind === 'LOCATION') {
        const lat = Number(location?.latitude);
        const lng = Number(location?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          return reply.status(400).send({
            success: false,
            error: 'Koordinat latitude & longitude lokasi wajib diisi dengan benar.',
          });
        }
      } else if (inferredKind === 'CONTACT') {
        if (!Array.isArray(sharedContacts) || sharedContacts.length === 0 || !sharedContacts[0]?.phoneNumber?.trim()) {
          return reply.status(400).send({
            success: false,
            error: 'Minimal 1 kontak beserta nomor WhatsApp wajib dipilih untuk dibagikan.',
          });
        }
      } else if (inferredKind === 'STICKER') {
        if (!mediaBase64 && !mediaUrl) {
          return reply.status(400).send({
            success: false,
            error: 'Data atau URL stiker wajib dipilih.',
          });
        }
      } else if (inferredKind === 'BUTTONS') {
        const cleanBody = String(interactiveButtons?.body || '').trim();
        const validButtons = Array.isArray(interactiveButtons?.buttons)
          ? interactiveButtons!.buttons.filter((b) => b && String(b.text || '').trim())
          : [];
        if (!cleanBody || validButtons.length === 0 || validButtons.length > 3) {
          return reply.status(400).send({
            success: false,
            error: 'Isi pesan dan 1 hingga 3 tombol interaktif wajib diisi',
          });
        }
        for (const b of validButtons) {
          if (b.type === 'url' && !/^https?:\/\/\S+$/i.test(String(b.url || '').trim())) {
            return reply.status(400).send({
              success: false,
              error: `URL pada tombol "${b.text}" wajib diawali http:// atau https://`,
            });
          }
          if (b.type === 'call' && !String(b.phoneNumber || '').trim()) {
            return reply.status(400).send({
              success: false,
              error: `Nomor telepon pada tombol "${b.text}" wajib diisi`,
            });
          }
          if (b.type === 'copy' && !String(b.copyCode || '').trim()) {
            return reply.status(400).send({
              success: false,
              error: `Kode salin pada tombol "${b.text}" wajib diisi`,
            });
          }
        }
      } else if (inferredKind === 'POLL') {
        const cleanQ = String(poll?.question || '').trim();
        const cleanOpts = Array.isArray(poll?.options)
          ? poll!.options.map((o) => String(o || '').trim()).filter(Boolean)
          : [];
        if (!cleanQ || cleanOpts.length < 2 || cleanOpts.length > 12) {
          return reply.status(400).send({
            success: false,
            error: 'Pertanyaan polling dan 2 hingga 12 pilihan wajib diisi',
          });
        }
      } else if (!bodyText && !mediaBase64) {
        return reply.status(400).send({ success: false, error: 'Pesan atau lampiran tidak boleh kosong' });
      }

      const companyId = getRequestCompanyId(req);
      const convList = await db
        .select({
          conv: conversations,
          contact: contacts,
        })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)));

      const conversation = convList[0];
      if (!conversation || !conversation.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      // Resolve optional quoted message reference in the same conversation
      let quotedLocalId: string | null = null;
      let quotedBodyText: string | null = null;
      let quotedSenderLabel: string | null = null;
      let quotedWahaId: string | undefined;
      if (replyToMessageId && replyToMessageId.trim()) {
        const quotedRows = await db
          .select()
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, replyToMessageId.trim()),
              eq(chatMessages.conversationId, conversation.conv.id)
            )
          )
          .limit(1);
        if (quotedRows[0]) {
          quotedLocalId = quotedRows[0].id;
          quotedBodyText = quotedRows[0].body.slice(0, 160);
          if (quotedRows[0].direction === 'OUTBOUND') {
            quotedSenderLabel =
              pickBestContactDisplayName(quotedRows[0].senderName, null, null) || 'Tim CS';
          } else if (conversation.conv.isGroup) {
            let groupQuotedContactName: string | null = null;
            const qPhone = normalizePhoneNumber(quotedRows[0].senderPhone || '');
            if (qPhone) {
              const variants = Array.from(
                new Set([qPhone, `+${qPhone}`, qPhone.startsWith('62') ? `0${qPhone.slice(2)}` : ''].filter(Boolean))
              );
              const matchedContacts = await db
                .select({ namaLengkap: contacts.namaLengkap })
                .from(contacts)
                .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                .limit(1);
              groupQuotedContactName = matchedContacts[0]?.namaLengkap || null;
            }
            quotedSenderLabel =
              pickBestContactDisplayName(
                groupQuotedContactName,
                quotedRows[0].senderName,
                quotedRows[0].senderPhone
              ) || 'Anggota Grup';
          } else {
            quotedSenderLabel =
              pickBestContactDisplayName(
                conversation.contact.namaLengkap,
                conversation.conv.pushName || quotedRows[0].senderName,
                conversation.contact.nomorWhatsapp
              ) || 'Pelanggan';
          }
          quotedWahaId = quotedRows[0].wahaMessageId || undefined;
        }
      }

      const isGroupConversation = Boolean(
        conversation.conv.isGroup ||
        conversation.conv.externalThreadId?.toLowerCase().endsWith('@g.us')
      );

      // Interpolate contact variables ({nama_panggilan}, {nama_lengkap}, {nomor_whatsapp}, {alamat}) for 1-on-1 chats
      if (!isGroupConversation && conversation.contact) {
        const contactObj = {
          namaLengkap: conversation.contact.namaLengkap || conversation.conv.pushName || '',
          namaPanggilan: conversation.contact.namaPanggilan || undefined,
          alamat: conversation.contact.alamat || undefined,
          nomorWhatsapp: conversation.contact.nomorWhatsapp || conversation.conv.externalThreadId?.replace(/@.*$/, '') || '',
        };
        if (bodyText) {
          bodyText = BroadcastService.personalizeMessage(bodyText, contactObj);
        }
        if (linkPreview?.title) {
          linkPreview.title = BroadcastService.personalizeMessage(linkPreview.title, contactObj);
        }
        if (linkPreview?.description) {
          linkPreview.description = BroadcastService.personalizeMessage(linkPreview.description, contactObj);
        }
        if (linkPreview?.caption) {
          linkPreview.caption = BroadcastService.personalizeMessage(linkPreview.caption, contactObj);
        }
        if (interactiveButtons?.body) {
          interactiveButtons.body = BroadcastService.personalizeMessage(interactiveButtons.body, contactObj);
        }
      }

      const targetSession = session?.trim() || conversation.conv.wahaSession || undefined;
      const convChannel = ((conversation.conv.channel || 'WHATSAPP').toUpperCase()) as OmnichannelType;
      const normalizedOutbound =
        convChannel === 'WHATSAPP'
          ? await normalizeOutboundBodyAndMentions({
            companyId,
            bodyText,
            rawMentions: mentions,
            sessionName: targetSession,
          })
          : { bodyText, mentions: Array.isArray(mentions) ? mentions : [] };
      bodyText = normalizedOutbound.bodyText;
      const effectiveMentions = normalizedOutbound.mentions;
      let sendResult: WahaSendResult;
      let mediaType: string | null = null;
      let storedMediaUrl: string | null = null;
      let persistedMessageType: 'TEXT' | 'MEDIA' | 'LOCATION' | 'CONTACT' | 'LINK' | 'BUTTONS' | 'POLL' = 'TEXT';
      let persistedBody = bodyText;
      let metadataRecord: Record<string, any> | null = null;

      if (convChannel !== 'WHATSAPP') {
        const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
        const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const reqPrefixRaw = String(req.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
        const reqPrefix = reqPrefixRaw && /^\/app\/[^/]+/i.test(reqPrefixRaw) ? reqPrefixRaw.replace(/\/+$/, '') : '';
        const reqPublicBaseUrl = reqHost ? `${reqProto}://${reqHost}${reqPrefix}` : undefined;

        if (inferredKind === 'LINK_PREVIEW' && linkPreview) {
          persistedMessageType = 'LINK';
          persistedBody = formatLinkPreviewFallbackText({
            url: linkPreview.url,
            title: linkPreview.title,
            description: linkPreview.description,
            caption: bodyText || linkPreview.caption,
          });
          metadataRecord = {
            kind: 'LINK',
            linkPreview: {
              url: linkPreview.url.trim(),
              title: linkPreview.title?.trim() || undefined,
              description: linkPreview.description?.trim() || undefined,
              caption: (bodyText || linkPreview.caption || '').trim() || undefined,
              imageUrl: linkPreview.imageUrl?.trim() || undefined,
            },
            usedFallbackText: true,
          };
        } else if (inferredKind === 'LOCATION' && location) {
          persistedMessageType = 'LOCATION';
          const lat = Number(location.latitude);
          const lng = Number(location.longitude);
          const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
          const locLabel = [location.name?.trim(), location.address?.trim()].filter(Boolean).join(' - ');
          persistedBody = locLabel ? `📍 ${locLabel}\n${mapsUrl}` : `📍 Lokasi: ${mapsUrl}`;
          metadataRecord = {
            kind: 'LOCATION',
            location: {
              latitude: lat,
              longitude: lng,
              ...(location.name?.trim() ? { name: location.name.trim() } : {}),
              ...(location.address?.trim() ? { address: location.address.trim() } : {}),
              url: mapsUrl,
            },
            usedFallbackText: true,
          };
        } else if (inferredKind === 'CONTACT' && Array.isArray(sharedContacts) && sharedContacts.length > 0) {
          persistedMessageType = 'CONTACT';
          const normalizedContacts: WahaSharedContactItem[] = sharedContacts.map((c) => {
            const norm = normalizePhoneNumber(c.phoneNumber) || c.phoneNumber.replace(/[^\d]/g, '');
            return {
              fullName: c.fullName?.trim() || `+${norm || c.phoneNumber}`,
              phones: [norm || c.phoneNumber.trim()],
              ...(norm ? { waId: norm } : {}),
              ...(c.organization?.trim() ? { organization: c.organization.trim() } : {}),
              ...(c.email?.trim() ? { email: c.email.trim() } : {}),
            };
          });
          persistedBody = normalizedContacts
            .map((c) => `👤 ${c.fullName}${c.organization ? ` (${c.organization})` : ''}: +${c.phones[0]}`)
            .join('\n');
          metadataRecord = {
            kind: 'CONTACT',
            sharedContacts: normalizedContacts,
            usedFallbackText: true,
          };
        } else if (mediaBase64) {
          persistedMessageType = 'MEDIA';
          const effectiveMediaMime =
            mediaMimetype || inferMimeFromFilename(mediaName) || 'application/octet-stream';
          mediaType = asDocument
            ? 'document'
            : effectiveMediaMime.startsWith('image/')
              ? 'image'
              : effectiveMediaMime.startsWith('video/')
                ? 'video'
                : effectiveMediaMime.startsWith('audio/')
                  ? 'audio'
                  : 'document';
          const lic = await licenseService.getLicense(companyId).catch(() => null);
          const maxBytes = (lic?.features?.maxAttachmentSizeMb || 25) * 1024 * 1024;
          const savedMedia = await saveBase64MediaFile({
            base64: mediaBase64,
            mimeType: effectiveMediaMime,
            fileName: mediaName,
            maxBytes,
            metadata: {
              companyId,
              channel: convChannel,
              source: 'OUTBOUND',
              originalFileName: mediaName,
              label: convChannel,
            },
          });
          storedMediaUrl = savedMedia.relativeUrl;
        } else if (mediaUrl) {
          persistedMessageType = 'MEDIA';
          storedMediaUrl = mediaUrl;
          const resolvedMime =
            mediaMimetype || inferMimeFromFilename(mediaName || mediaUrl) || 'application/octet-stream';
          mediaType = asDocument
            ? 'document'
            : resolvedMime.startsWith('image/')
              ? 'image'
              : resolvedMime.startsWith('video/')
                ? 'video'
                : resolvedMime.startsWith('audio/')
                  ? 'audio'
                  : 'document';
        } else if (!bodyText) {
          return reply.status(400).send({
            success: false,
            error: `Pengiriman pesan di ${convChannel} memerlukan teks, media, lokasi, kontak, atau tautan`,
          });
        }

        try {
          const out = await sendOutboundChannelMessage({
            channel: convChannel,
            channelAccountId: conversation.conv.channelAccountId,
            contactId: conversation.conv.contactId,
            externalThreadId: conversation.conv.externalThreadId,
            text: persistedBody,
            mediaUrl: storedMediaUrl,
            mediaType,
            publicBaseUrl: reqPublicBaseUrl,
          });
          sendResult = { success: true, messageId: out.externalMessageId || undefined };
        } catch (chErr: any) {
          sendResult = {
            success: false,
            error: chErr?.message || `Gagal mengirim pesan ${convChannel}`,
          };
        }
      } else {
        const targetWa = await resolveWhatsAppTarget(conversation.conv, conversation.contact);
        if (!targetWa) {
          return reply.status(400).send({
            success: false,
            error: 'Kontak ini belum memiliki nomor WhatsApp atau WhatsApp ID (@lid)',
          });
        }
        if (inferredKind === 'LINK_PREVIEW' && linkPreview) {
          persistedMessageType = 'LINK';
          const effectiveCaption = (bodyText || linkPreview.caption || '').trim();
          persistedBody = formatLinkPreviewFallbackText({
            url: linkPreview.url,
            title: linkPreview.title,
            description: linkPreview.description,
            caption: effectiveCaption,
          });
          sendResult = await wahaService.sendLinkPreviewMessage(
            targetWa,
            {
              url: linkPreview.url.trim(),
              title: linkPreview.title?.trim() || undefined,
              description: linkPreview.description?.trim() || undefined,
              caption: effectiveCaption || undefined,
              imageUrl: linkPreview.imageUrl?.trim() || undefined,
              highQuality: linkPreview.highQuality !== false,
              replyTo: quotedWahaId,
            },
            targetSession
          );
          metadataRecord = {
            kind: 'LINK',
            linkPreview: {
              url: linkPreview.url.trim(),
              title: linkPreview.title?.trim() || undefined,
              description: linkPreview.description?.trim() || undefined,
              caption: effectiveCaption || undefined,
              imageUrl: linkPreview.imageUrl?.trim() || undefined,
            },
            ...(sendResult.usedFallbackText ? { usedFallbackText: true } : {}),
            ...(sendResult.fallbackReason ? { fallbackReason: sendResult.fallbackReason } : {}),
          };
        } else if (inferredKind === 'BUTTONS' && interactiveButtons) {
          persistedMessageType = 'BUTTONS';
          const cleanButtons = interactiveButtons.buttons
            .filter((b) => b && String(b.text || '').trim())
            .map((b) => ({
              type: b.type,
              text: b.text.trim(),
              ...(b.url ? { url: b.url.trim() } : {}),
              ...(b.phoneNumber ? { phoneNumber: b.phoneNumber.trim() } : {}),
              ...(b.copyCode ? { copyCode: b.copyCode.trim() } : {}),
            }));
          persistedBody = formatInteractiveButtonsFallbackText({
            header: interactiveButtons.header,
            body: interactiveButtons.body,
            footer: interactiveButtons.footer,
            buttons: cleanButtons,
          });
          sendResult = await wahaService.sendButtonsMessage(
            targetWa,
            {
              header: interactiveButtons.header?.trim() || undefined,
              body: interactiveButtons.body.trim(),
              footer: interactiveButtons.footer?.trim() || undefined,
              buttons: cleanButtons,
              fallbackTextOnUnsupported: interactiveButtons.fallbackTextOnUnsupported,
              replyTo: quotedWahaId,
            },
            targetSession
          );
          metadataRecord = {
            kind: 'BUTTONS',
            interactiveButtons: {
              header: interactiveButtons.header?.trim() || undefined,
              body: interactiveButtons.body.trim(),
              footer: interactiveButtons.footer?.trim() || undefined,
              fallbackTextOnUnsupported: interactiveButtons.fallbackTextOnUnsupported,
              buttons: cleanButtons,
            },
            ...(sendResult.usedFallbackText ? { usedFallbackText: true } : {}),
            ...(sendResult.fallbackReason ? { fallbackReason: sendResult.fallbackReason } : {}),
          };
        } else if (inferredKind === 'POLL' && poll) {
          persistedMessageType = 'POLL';
          const cleanOptions = poll.options.map((o) => o.trim()).filter(Boolean);
          const cleanPoll: OutboundPollPayload = {
            question: poll.question.trim(),
            options: cleanOptions,
            multipleAnswers: Boolean(poll.multipleAnswers),
          };
          persistedBody = buildPollFallbackDisplayText(cleanPoll);
          sendResult = await wahaService.sendPollMessage(
            targetWa,
            {
              ...cleanPoll,
              replyTo: quotedWahaId,
            },
            targetSession
          );
          metadataRecord = {
            kind: 'POLL',
            poll: cleanPoll,
          };
        } else if (inferredKind === 'LOCATION' && location) {
          persistedMessageType = 'LOCATION';
          const lat = Number(location.latitude);
          const lng = Number(location.longitude);
          const cleanName = location.name?.trim() || undefined;
          const cleanAddr = location.address?.trim() || undefined;
          const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
          const locLabel = [cleanName, cleanAddr].filter(Boolean).join(' — ');
          persistedBody = locLabel ? `[Lokasi] ${locLabel}` : `[Lokasi dibagikan] ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
          sendResult = await wahaService.sendLocation(
            targetWa,
            {
              latitude: lat,
              longitude: lng,
              title: cleanName,
              address: cleanAddr,
              replyTo: quotedWahaId,
            },
            targetSession
          );
          metadataRecord = {
            kind: 'LOCATION',
            location: {
              latitude: lat,
              longitude: lng,
              ...(cleanName ? { name: cleanName } : {}),
              ...(cleanAddr ? { address: cleanAddr } : {}),
              url: mapsUrl,
            },
            ...(sendResult.usedFallbackText ? { usedFallbackText: true } : {}),
          };
        } else if (inferredKind === 'CONTACT' && Array.isArray(sharedContacts) && sharedContacts.length > 0) {
          persistedMessageType = 'CONTACT';
          const normalizedContacts: WahaSharedContactItem[] = sharedContacts.map((c) => {
            const norm = normalizePhoneNumber(c.phoneNumber) || c.phoneNumber.replace(/[^\d]/g, '');
            return {
              fullName: c.fullName?.trim() || `+${norm || c.phoneNumber}`,
              phones: [norm || c.phoneNumber.trim()],
              ...(norm ? { waId: norm } : {}),
              ...(c.organization?.trim() ? { organization: c.organization.trim() } : {}),
              ...(c.email?.trim() ? { email: c.email.trim() } : {}),
            };
          });
          const first = normalizedContacts[0];
          const extra = normalizedContacts.length > 1 ? ` +${normalizedContacts.length - 1} lainnya` : '';
          persistedBody = `[Kontak] ${first.fullName} (+${first.phones[0]})${extra}`;
          sendResult = await wahaService.sendContactVcard(
            targetWa,
            sharedContacts,
            targetSession,
            quotedWahaId
          );
          metadataRecord = {
            kind: 'CONTACT',
            sharedContacts: normalizedContacts,
            ...(sendResult.usedFallbackText ? { usedFallbackText: true } : {}),
          };
        } else if (inferredKind === 'STICKER' && (mediaBase64 || mediaUrl)) {
          persistedMessageType = 'MEDIA';
          mediaType = 'image';
          persistedBody = '[Stiker]';
          let stickerDataUri = mediaBase64 || '';
          let stickerMime = mediaMimetype || 'image/webp';
          if (mediaUrl) {
            const loaded = await readUploadedMediaAsDataUri(mediaUrl);
            if (!loaded) {
              return reply.status(400).send({
                success: false,
                error: 'Berkas stiker tersimpan tidak ditemukan. Silakan unggah ulang stiker.',
              });
            }
            stickerDataUri = loaded.dataUri;
            stickerMime = loaded.mimetype || 'image/webp';
            storedMediaUrl = mediaUrl;
          } else if (mediaBase64) {
            try {
              const savedMedia = await saveBase64MediaFile({
                base64: mediaBase64,
                mimeType: stickerMime,
                fileName: mediaName || 'sticker.webp',
                maxBytes: 5 * 1024 * 1024,
                metadata: {
                  channel: conversation.conv.channel || 'WHATSAPP',
                  sessionName: targetSession,
                  source: 'OUTBOUND',
                  originalFileName: mediaName || 'sticker.webp',
                  label: targetSession ? `WA • ${targetSession}` : 'WhatsApp',
                },
              });
              storedMediaUrl = savedMedia.relativeUrl;
            } catch {
              storedMediaUrl = mediaBase64;
            }
          }
          sendResult = await wahaService.sendSticker(
            targetWa,
            {
              base64: stickerDataUri,
              mimetype: stickerMime,
              filename: mediaName || 'sticker.webp',
              replyTo: quotedWahaId,
            },
            targetSession
          );
          metadataRecord = {
            kind: 'STICKER',
            sticker: { isAnimated: false },
          };
        } else if (mediaBase64) {
          const rawMime = String(mediaMimetype || '').split(';')[0].trim().toLowerCase();
          const effectiveMediaMime =
            rawMime && rawMime !== 'application/octet-stream'
              ? rawMime
              : inferMimeFromFilename(mediaName) || rawMime || 'application/octet-stream';
          persistedMessageType = 'MEDIA';
          mediaType = asDocument
            ? 'document'
            : effectiveMediaMime.startsWith('image/')
              ? 'image'
              : effectiveMediaMime.startsWith('video/')
                ? 'video'
                : effectiveMediaMime.startsWith('audio/')
                  ? 'audio'
                  : 'document';
          try {
            const lic = await licenseService.getLicense(companyId).catch(() => null);
            const maxBytes = (lic?.features?.maxAttachmentSizeMb || 25) * 1024 * 1024;
            const savedMedia = await saveBase64MediaFile({
              base64: mediaBase64,
              mimeType: effectiveMediaMime,
              fileName: mediaName,
              maxBytes,
              metadata: {
                companyId,
                channel: conversation.conv.channel || 'WHATSAPP',
                sessionName: targetSession,
                source: 'OUTBOUND',
                originalFileName: mediaName,
                label: targetSession ? `WA • ${targetSession}` : 'WhatsApp',
              },
            });
            storedMediaUrl = savedMedia.relativeUrl;
          } catch (saveErr: any) {
            if (mediaType === 'image') {
              storedMediaUrl = mediaBase64.startsWith('data:')
                ? mediaBase64
                : `data:${effectiveMediaMime};base64,${mediaBase64}`;
            } else {
              console.warn('[Conversations] Gagal menyimpan berkas lampiran ke disk:', saveErr?.message);
            }
          }
          sendResult = await wahaService.sendMediaMessage(
            targetWa,
            {
              base64: mediaBase64,
              mimetype: effectiveMediaMime,
              filename: mediaName || 'attachment',
              caption: bodyText,
              replyTo: quotedWahaId,
              mentions: effectiveMentions.length > 0 ? effectiveMentions : undefined,
              asDocument: Boolean(asDocument),
            },
            targetSession
          );
          if (isHd || asDocument) {
            metadataRecord = {
              ...(metadataRecord || {}),
              ...(isHd ? { isHd: true } : {}),
              ...(asDocument ? { asDocument: true } : {}),
            };
          }
        } else if (mediaUrl) {
          const loadedMedia = await readUploadedMediaAsDataUri(mediaUrl, mediaMimetype || undefined);
          const resolvedMime = loadedMedia?.mimetype || mediaMimetype || 'application/octet-stream';
          persistedMessageType = 'MEDIA';
          storedMediaUrl = mediaUrl;
          mediaType = asDocument
            ? 'document'
            : resolvedMime.startsWith('image/')
              ? 'image'
              : resolvedMime.startsWith('video/')
                ? 'video'
                : resolvedMime.startsWith('audio/')
                  ? 'audio'
                  : 'document';
          if (loadedMedia?.dataUri) {
            sendResult = await wahaService.sendMediaMessage(
              targetWa,
              {
                base64: loadedMedia.dataUri,
                mimetype: resolvedMime,
                filename: mediaName || 'attachment',
                caption: bodyText,
                replyTo: quotedWahaId,
                mentions: effectiveMentions.length > 0 ? effectiveMentions : undefined,
                asDocument: Boolean(asDocument),
              },
              targetSession
            );
            if (isHd || asDocument) {
              metadataRecord = {
                ...(metadataRecord || {}),
                ...(isHd ? { isHd: true } : {}),
                ...(asDocument ? { asDocument: true } : {}),
              };
            }
          } else {
            sendResult = await wahaService.sendTextMessage(
              targetWa,
              bodyText || mediaName || 'Lampiran Media',
              targetSession,
              {
                replyTo: quotedWahaId,
                mentions: effectiveMentions.length > 0 ? effectiveMentions : undefined,
              }
            );
          }
        } else {
          sendResult = await wahaService.sendTextMessage(
            targetWa,
            bodyText,
            targetSession,
            {
              replyTo: quotedWahaId,
              mentions: effectiveMentions.length > 0 ? effectiveMentions : undefined,
            }
          );
        }
      }

      if (effectiveMentions.length > 0) {
        metadataRecord = { ...(metadataRecord || {}), mentions: effectiveMentions };
      }
      if (isForwarded) {
        metadataRecord = {
          ...(metadataRecord || {}),
          forwarded: true,
          forwardingScore: 1,
          ...(forwardedFromSender ? { forwardedFromSender: String(forwardedFromSender).trim() } : {}),
          ...(forwardedFromChannel ? { forwardedFromChannel: String(forwardedFromChannel).trim() } : {}),
        };
      }

      const now = new Date();
      const messageId = crypto.randomUUID();
      const displayBody =
        persistedBody || (mediaName ? `[Lampiran: ${mediaName}]` : '[Lampiran Media]');
      const effectiveSession = sendResult.sessionUsed || targetSession || null;
      const sendErrorMsg = sendResult.success ? null : (sendResult.error || 'Gagal mengirim pesan WhatsApp');
      const crmMetadataJson = JSON.stringify({
        ...(metadataRecord || {}),
        sentVia: 'CRM',
        actorName: currentAgentName,
      });

      // Reconcile race condition: WAHA `message.any` (fromMe) webhook can arrive and insert
      // the outbound row BEFORE `sendTextMessage` / `sendMediaMessage` HTTP response returns.
      let inserted: (typeof chatMessages.$inferSelect)[] = [];
      if (convChannel === 'WHATSAPP' && sendResult.success) {
        const sentWahaId = sendResult.messageId ? String(sendResult.messageId).trim() : null;
        const jidStanzaMatch = sentWahaId?.match(/@(?:g\.us|c\.us|s\.whatsapp\.net|lid|broadcast)_([^_@]+)(?:_|$)/i);
        const fallbackStanza =
          jidStanzaMatch?.[1] ||
          (sentWahaId && sentWahaId.includes('_') ? sentWahaId.split('_').pop() : sentWahaId) ||
          null;
        const cleanStanza =
          fallbackStanza && fallbackStanza.length >= 6 && !fallbackStanza.includes('@')
            ? fallbackStanza
            : null;
        const raceCutoff = new Date(now.getTime() - 15_000);
        const raceConditions: any[] = [];
        if (sentWahaId) {
          raceConditions.push(eq(chatMessages.wahaMessageId, sentWahaId));
        }
        if (cleanStanza) {
          const esc = cleanStanza.replace(/[\\%_]/g, '\\$&');
          raceConditions.push(
            eq(chatMessages.wahaMessageId, cleanStanza),
            like(chatMessages.wahaMessageId, `%_${esc}`),
            like(chatMessages.wahaMessageId, `%_${esc}_%`)
          );
        }
        if (displayBody.trim().length > 0) {
          raceConditions.push(
            and(
              eq(chatMessages.direction, 'OUTBOUND'),
              eq(chatMessages.body, displayBody),
              gte(chatMessages.createdAt, raceCutoff)
            )
          );
        }
        if (raceConditions.length > 0) {
          const existingWebhookRow = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.conversationId, conversation.conv.id),
                eq(chatMessages.direction, 'OUTBOUND'),
                gte(chatMessages.createdAt, raceCutoff),
                or(...raceConditions)
              )
            )
            .orderBy(desc(chatMessages.createdAt))
            .limit(1);
          if (existingWebhookRow[0]) {
            let existingMeta: Record<string, any> = {};
            try {
              existingMeta = existingWebhookRow[0].metadataJson
                ? JSON.parse(existingWebhookRow[0].metadataJson)
                : {};
            } catch {
              existingMeta = {};
            }
            // Only reconcile if the existing row was created by the WAHA webhook (not a separate CRM send)
            if (existingMeta.sentVia !== 'CRM') {
              inserted = await db
                .update(chatMessages)
                .set({
                  senderName: currentAgentName,
                  wahaSession: effectiveSession || existingWebhookRow[0].wahaSession,
                  wahaMessageId: sentWahaId || existingWebhookRow[0].wahaMessageId,
                  mediaUrl: storedMediaUrl || existingWebhookRow[0].mediaUrl,
                  mediaType: mediaType || existingWebhookRow[0].mediaType,
                  mediaName: mediaName || existingWebhookRow[0].mediaName,
                  replyToMessageId: quotedLocalId || existingWebhookRow[0].replyToMessageId,
                  replyToBody: quotedBodyText || existingWebhookRow[0].replyToBody,
                  replyToSender: quotedSenderLabel || existingWebhookRow[0].replyToSender,
                  metadataJson: crmMetadataJson,
                  status: 'SENT',
                })
                .where(eq(chatMessages.id, existingWebhookRow[0].id))
                .returning();
            }
          }
        }
      }

      if (inserted.length === 0) {
        inserted = await db
          .insert(chatMessages)
          .values({
            id: messageId,
            companyId,
            conversationId: conversation.conv.id,
            contactId: conversation.conv.contactId,
            direction: 'OUTBOUND',
            senderName: currentAgentName,
            messageType: persistedMessageType,
            channel: convChannel,
            externalMessageId: convChannel === 'WHATSAPP' ? null : (sendResult.messageId || null),
            wahaSession: convChannel === 'WHATSAPP' ? effectiveSession : null,
            body: displayBody,
            mediaUrl: storedMediaUrl,
            mediaType,
            mediaName: mediaName || null,
            replyToMessageId: quotedLocalId,
            replyToBody: quotedBodyText,
            replyToSender: quotedSenderLabel,
            metadataJson: crmMetadataJson,
            wahaMessageId: convChannel === 'WHATSAPP' && sendResult.success ? (sendResult.messageId || null) : null,
            status: sendResult.success ? 'SENT' : 'FAILED',
            ackStatus: sendResult.success ? 1 : -1,
            errorMessage: sendErrorMsg,
            sentAt: sendResult.success ? now : null,
            createdAt: now,
          })
          .returning();
      }

      if (sendResult.success) {
        await db
          .update(conversations)
          .set({
            wahaSession: effectiveSession || conversation.conv.wahaSession,
            firstResponseAt:
              conversation.conv.firstInboundAt && !conversation.conv.firstResponseAt
                ? now
                : conversation.conv.firstResponseAt,
            lastMessage: displayBody,
            lastMessageAt: now,
            updatedAt: now,
          })
          .where(eq(conversations.id, conversation.conv.id));
      }

      liveEvents.emit('conversations:update', { conversationId: conversation.conv.id }, companyId);
      liveEvents.emit('tracking:update', { conversationId: conversation.conv.id }, companyId);

      const sentMentionMap = await resolveMessageMentions({
        companyId,
        messages: inserted,
      });
      const enrichedInserted = {
        ...inserted[0],
        ...(sentMentionMap.get(inserted[0].id)?.length
          ? { mentionedContacts: sentMentionMap.get(inserted[0].id) }
          : {}),
      };

      return reply.status(201).send({
        success: true,
        sendFailed: !sendResult.success,
        error: sendErrorMsg || undefined,
        data: enrichedInserted,
      });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // GET per-participant delivery & read receipts for a message (especially WhatsApp groups)
  fastify.get('/:id/messages/:messageId/receipts', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const [convRow] = await db
        .select({
          id: conversations.id,
          isGroup: conversations.isGroup,
          externalThreadId: conversations.externalThreadId,
          wahaSession: conversations.wahaSession,
        })
        .from(conversations)
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      if (!convRow) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const [msgRow] = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, req.params.messageId),
            eq(chatMessages.conversationId, req.params.id),
            eq(chatMessages.companyId, companyId)
          )
        )
        .limit(1);
      if (!msgRow) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }

      let meta: Record<string, any> = {};
      if (msgRow.metadataJson) {
        try {
          meta = JSON.parse(msgRow.metadataJson);
        } catch {
          meta = {};
        }
      }

      const rawReceipts: Array<{
        jid: string;
        phone?: string | null;
        name?: string | null;
        ackStatus: number;
        deliveredAt?: string | null;
        readAt?: string | null;
        playedAt?: string | null;
      }> = Array.isArray(meta?.receipts) ? meta.receipts : [];

      // Enrich contact display names & avatars by phone and @lid identity
      const lidJids = Array.from(
        new Set(
          rawReceipts
            .map((r) => String(r.jid || '').trim())
            .filter((j) => j.toLowerCase().endsWith('@lid'))
        )
      );
      const lidSenderFallback = new Map<string, { name: string | null; phone: string | null }>();
      if (lidJids.length > 0) {
        const senderRows = await db
          .select({
            senderJid: chatMessages.senderJid,
            senderName: chatMessages.senderName,
            senderPhone: chatMessages.senderPhone,
          })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.companyId, companyId),
              inArray(chatMessages.senderJid, lidJids)
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(50);
        for (const sr of senderRows) {
          if (!sr.senderJid) continue;
          const key = sr.senderJid.toLowerCase();
          if (!lidSenderFallback.has(key)) {
            lidSenderFallback.set(key, {
              name: sr.senderName && !isGenericDisplayName(sr.senderName) ? sr.senderName : null,
              phone: sr.senderPhone ? normalizePhoneNumber(sr.senderPhone) || null : null,
            });
          }
        }
      }

      const phones = Array.from(
        new Set(
          [
            ...rawReceipts.map((r) => (r.phone ? String(r.phone).replace(/\D/g, '') : '')),
            ...Array.from(lidSenderFallback.values()).map((v) => v.phone || ''),
          ].filter(Boolean)
        )
      );
      const contactByPhone = new Map<string, { name: string; avatarUrl: string | null }>();
      if (phones.length > 0) {
        const variants = Array.from(
          new Set(
            phones.flatMap((p) => [p, `+${p}`, p.startsWith('62') ? `0${p.slice(2)}` : ''].filter(Boolean))
          )
        );
        const cRows = await db
          .select({
            nomorWhatsapp: contacts.nomorWhatsapp,
            namaLengkap: contacts.namaLengkap,
            profilePictureUrl: contacts.profilePictureUrl,
          })
          .from(contacts)
          .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)));
        for (const c of cRows) {
          const digits = String(c.nomorWhatsapp || '').replace(/\D/g, '');
          const norm = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
          if (norm) {
            contactByPhone.set(norm, { name: c.namaLengkap, avatarUrl: c.profilePictureUrl || null });
          }
        }
      }

      const enriched = rawReceipts.map((r) => {
        const lidInfo = lidSenderFallback.get(String(r.jid || '').toLowerCase());
        const rawPhone = r.phone || lidInfo?.phone || null;
        const normPhone = rawPhone
          ? (() => {
            const d = String(rawPhone).replace(/\D/g, '');
            return d.startsWith('0') ? `62${d.slice(1)}` : d;
          })()
          : null;
        const matched = normPhone ? contactByPhone.get(normPhone) : undefined;
        return {
          jid: r.jid,
          phone: normPhone || rawPhone || null,
          name:
            matched?.name ||
            (r.name && !isGenericDisplayName(r.name) ? r.name : null) ||
            lidInfo?.name ||
            (normPhone ? `+${normPhone}` : r.jid.replace(/@.*$/, '')),
          avatarUrl: matched?.avatarUrl || null,
          ackStatus: r.ackStatus || 2,
          deliveredAt: r.deliveredAt || null,
          readAt: r.readAt || null,
          playedAt: r.playedAt || null,
        };
      });

      const readBy = enriched
        .filter((r) => r.ackStatus >= 3)
        .sort((a, b) => new Date(b.readAt || 0).getTime() - new Date(a.readAt || 0).getTime());
      const deliveredTo = enriched
        .filter((r) => r.ackStatus === 2)
        .sort((a, b) => new Date(b.deliveredAt || 0).getTime() - new Date(a.deliveredAt || 0).getTime());

      return reply.send({
        success: true,
        data: {
          messageId: msgRow.id,
          isGroup: Boolean(convRow.isGroup),
          ackStatus: msgRow.ackStatus,
          status: msgRow.status,
          sentAt: msgRow.sentAt,
          deliveredAt: msgRow.deliveredAt,
          readAt: msgRow.readAt,
          readBy,
          deliveredTo,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST retry sending a FAILED outbound message in-place
  fastify.post('/:id/messages/:messageId/retry', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
    Body: { session?: string } | undefined;
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const msgRows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, req.params.messageId),
            eq(chatMessages.conversationId, req.params.id),
            eq(chatMessages.companyId, companyId)
          )
        );
      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }
      if (msg.direction !== 'OUTBOUND' || (msg.status !== 'FAILED' && msg.ackStatus >= 0)) {
        return reply.status(400).send({ success: false, error: 'Hanya pesan keluar yang gagal yang dapat dikirim ulang' });
      }

      const convList = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)));
      const conversation = convList[0];
      if (!conversation || !conversation.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const targetSession = req.body?.session?.trim() || msg.wahaSession || conversation.conv.wahaSession || undefined;
      const convChannel = ((conversation.conv.channel || 'WHATSAPP').toUpperCase()) as OmnichannelType;
      let sendResult: WahaSendResult;
      let parsedMeta: Record<string, any> | null = null;
      if (msg.metadataJson) {
        try {
          parsedMeta = JSON.parse(msg.metadataJson);
        } catch {
          parsedMeta = null;
        }
      }

      if (convChannel !== 'WHATSAPP') {
        const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
        const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const reqPrefixRaw = String(req.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
        const reqPrefix = reqPrefixRaw && /^\/app\/[^/]+/i.test(reqPrefixRaw) ? reqPrefixRaw.replace(/\/+$/, '') : '';
        const reqPublicBaseUrl = reqHost ? `${reqProto}://${reqHost}${reqPrefix}` : undefined;
        try {
          const out = await sendOutboundChannelMessage({
            channel: convChannel,
            channelAccountId: conversation.conv.channelAccountId,
            contactId: conversation.conv.contactId,
            externalThreadId: conversation.conv.externalThreadId,
            text: msg.mediaUrl && msg.body.startsWith('[Lampiran') ? '' : msg.body,
            mediaUrl: msg.mediaUrl,
            mediaType: msg.mediaType,
            publicBaseUrl: reqPublicBaseUrl,
          });
          sendResult = { success: true, messageId: out.externalMessageId || undefined };
        } catch (chErr: any) {
          sendResult = {
            success: false,
            error: chErr?.message || `Gagal mengirim ulang pesan ${convChannel}`,
          };
        }
      } else {
        const targetWa = await resolveWhatsAppTarget(conversation.conv, conversation.contact);
        if (!targetWa) {
          return reply.status(400).send({
            success: false,
            error: 'Kontak ini belum memiliki nomor WhatsApp atau WhatsApp ID (@lid)',
          });
        }
        let retryWahaReplyTo: string | undefined;
        if (msg.replyToMessageId) {
          const quotedRows = await db
            .select({ wahaMessageId: chatMessages.wahaMessageId })
            .from(chatMessages)
            .where(eq(chatMessages.id, msg.replyToMessageId))
            .limit(1);
          retryWahaReplyTo = quotedRows[0]?.wahaMessageId || undefined;
        }
        if (msg.messageType === 'LINK' && parsedMeta?.linkPreview?.url) {
          sendResult = await wahaService.sendLinkPreviewMessage(
            targetWa,
            {
              ...parsedMeta.linkPreview,
              replyTo: retryWahaReplyTo,
            },
            targetSession
          );
        } else if (msg.messageType === 'BUTTONS' && parsedMeta?.interactiveButtons?.body) {
          sendResult = await wahaService.sendButtonsMessage(
            targetWa,
            {
              ...parsedMeta.interactiveButtons,
              replyTo: retryWahaReplyTo,
            },
            targetSession
          );
        } else if (msg.messageType === 'POLL' && parsedMeta?.poll?.question) {
          sendResult = await wahaService.sendPollMessage(
            targetWa,
            {
              ...parsedMeta.poll,
              replyTo: retryWahaReplyTo,
            },
            targetSession
          );
        } else if (msg.messageType === 'LOCATION' && parsedMeta?.location) {
          sendResult = await wahaService.sendLocation(
            targetWa,
            {
              latitude: Number(parsedMeta.location.latitude),
              longitude: Number(parsedMeta.location.longitude),
              title: parsedMeta.location.name,
              address: parsedMeta.location.address,
              replyTo: retryWahaReplyTo,
            },
            targetSession
          );
        } else if (msg.messageType === 'CONTACT' && Array.isArray(parsedMeta?.sharedContacts) && parsedMeta.sharedContacts.length > 0) {
          sendResult = await wahaService.sendContactVcard(
            targetWa,
            parsedMeta.sharedContacts.map((c: any) => ({
              fullName: c.fullName || 'Kontak',
              phoneNumber: c.phones?.[0] || c.waId || '',
              organization: c.organization,
              email: c.email,
            })),
            targetSession,
            retryWahaReplyTo
          );
        } else if (msg.messageType === 'MEDIA') {
          const loaded = msg.mediaUrl ? await readUploadedMediaAsDataUri(msg.mediaUrl) : null;
          if (!loaded) {
            return reply.status(400).send({
              success: false,
              error: 'Lampiran berkas tidak tersimpan untuk kirim ulang. Unggah ulang berkas melalui kolom balas.',
            });
          }
          if (parsedMeta?.kind === 'STICKER') {
            sendResult = await wahaService.sendSticker(
              targetWa,
              {
                base64: loaded.dataUri,
                mimetype: loaded.mimetype || 'image/webp',
                filename: msg.mediaName || 'sticker.webp',
                replyTo: retryWahaReplyTo,
              },
              targetSession
            );
          } else {
            sendResult = await wahaService.sendMediaMessage(
              targetWa,
              {
                base64: loaded.dataUri,
                mimetype: loaded.mimetype,
                filename: msg.mediaName || 'attachment',
                caption: msg.body.startsWith('[Lampiran:') ? '' : msg.body,
                replyTo: retryWahaReplyTo,
              },
              targetSession
            );
          }
        } else {
          sendResult = await wahaService.sendTextMessage(
            targetWa,
            msg.body,
            targetSession,
            retryWahaReplyTo ? { replyTo: retryWahaReplyTo } : undefined
          );
        }
      }

      const now = new Date();
      const effectiveSession = sendResult.sessionUsed || targetSession || null;
      const sendErrorMsg = sendResult.success ? null : (sendResult.error || 'Gagal mengirim ulang pesan WhatsApp');
      const nextMetaJson = parsedMeta
        ? JSON.stringify({
          ...parsedMeta,
          ...(sendResult.usedFallbackText ? { usedFallbackText: true } : {}),
          ...(sendResult.fallbackReason ? { fallbackReason: sendResult.fallbackReason } : {}),
        })
        : msg.metadataJson;

      const [updated] = await db
        .update(chatMessages)
        .set({
          wahaSession: convChannel === 'WHATSAPP' ? effectiveSession : null,
          wahaMessageId: convChannel === 'WHATSAPP' && sendResult.success ? (sendResult.messageId || null) : null,
          externalMessageId: convChannel === 'WHATSAPP' ? null : (sendResult.messageId || null),
          metadataJson: nextMetaJson,
          status: sendResult.success ? 'SENT' : 'FAILED',
          ackStatus: sendResult.success ? 1 : -1,
          errorMessage: sendErrorMsg,
          sentAt: sendResult.success ? now : null,
        })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      if (sendResult.success) {
        await db
          .update(conversations)
          .set({
            wahaSession: effectiveSession || conversation.conv.wahaSession,
            firstResponseAt:
              conversation.conv.firstInboundAt && !conversation.conv.firstResponseAt
                ? now
                : conversation.conv.firstResponseAt,
            lastMessage: msg.body,
            lastMessageAt: now,
            updatedAt: now,
          })
          .where(eq(conversations.id, conversation.conv.id));
      }

      liveEvents.emit('conversations:update', { conversationId: conversation.conv.id }, companyId);
      liveEvents.emit('tracking:update', { conversationId: conversation.conv.id }, companyId);

      return reply.send({
        success: sendResult.success,
        error: sendErrorMsg || undefined,
        data: updated,
      });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // PUT edit/modify a single message (WhatsApp outbound via WAHA + local CRM audit trail, or internal NOTE)
  fastify.put('/:id/messages/:messageId', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
    Body?: { body?: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const newBody = String(req.body?.body || '').trim();
      if (!newBody) {
        return reply.status(400).send({ success: false, error: 'Isi pesan tidak boleh kosong.' });
      }
      if (newBody.length > 4096) {
        return reply.status(400).send({ success: false, error: 'Isi pesan maksimal 4096 karakter.' });
      }

      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);

      const convRow = convRows[0];
      if (!convRow?.conv || !convRow.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const msgRows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, req.params.messageId),
            eq(chatMessages.conversationId, convRow.conv.id),
            eq(chatMessages.companyId, companyId)
          )
        )
        .limit(1);

      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }

      let prevMeta: Record<string, any> = {};
      if (msg.metadataJson) {
        try {
          prevMeta = JSON.parse(msg.metadataJson);
        } catch {
          prevMeta = {};
        }
      }
      if (prevMeta.revoked) {
        return reply.status(400).send({ success: false, error: 'Pesan yang sudah ditarik tidak dapat diubah.' });
      }
      if (msg.body.trim() === newBody) {
        return reply.send({ success: true, data: msg });
      }

      const isNote = msg.messageType === 'NOTE';
      if (!isNote) {
        const convChannel = (msg.channel || convRow.conv.channel || 'WHATSAPP').toUpperCase();
        if (convChannel !== 'WHATSAPP') {
          return reply.status(400).send({
            success: false,
            error: `Ubah pesan saat ini hanya didukung untuk WhatsApp dan catatan internal (kanal ini: ${convChannel}).`,
          });
        }
        if (msg.direction !== 'OUTBOUND') {
          return reply.status(400).send({
            success: false,
            error: 'Hanya pesan keluar Anda yang dapat diubah di WhatsApp.',
          });
        }
        if (!msg.wahaMessageId) {
          return reply.status(400).send({
            success: false,
            error: 'Pesan ini belum memiliki ID pesan WhatsApp yang terkirim sehingga tidak bisa diubah.',
          });
        }

        const targetWa = await resolveWhatsAppTarget(convRow.conv, convRow.contact);
        if (!targetWa) {
          return reply.status(400).send({
            success: false,
            error: 'Target nomor/ID WhatsApp tidak ditemukan untuk mengubah pesan.',
          });
        }

        const targetSession =
          msg.wahaSession ||
          req.body?.session?.trim() ||
          convRow.conv.wahaSession ||
          undefined;

        const editResult = await wahaService.editMessage(
          targetWa,
          msg.wahaMessageId,
          newBody,
          targetSession
        );
        if (!editResult.success) {
          return reply.status(400).send({
            success: false,
            error: editResult.error || 'Gagal mengubah pesan di WhatsApp (WAHA).',
          });
        }
      }

      const currentUser = await getCurrentAuthUser(req);
      const editedBy = currentUser?.name || 'CS';
      const editedAt = new Date().toISOString();
      const prevHistory: Array<{ body: string; editedAt: string; editedBy?: string }> = Array.isArray(
        prevMeta.editHistory
      )
        ? prevMeta.editHistory
        : [];
      const updatedMeta = {
        ...prevMeta,
        edited: true,
        editedAt,
        editedBy,
        editedBySender: false,
        editHistory: [...prevHistory, { body: msg.body, editedAt, editedBy }].slice(-10),
      };
      const serializedMeta = JSON.stringify(updatedMeta);

      const [updatedMsg] = await db
        .update(chatMessages)
        .set({
          body: newBody,
          metadataJson: serializedMeta,
        })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      if (!isNote) {
        const latestMsgRows = await db
          .select({ id: chatMessages.id })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.conversationId, convRow.conv.id),
              ne(chatMessages.messageType, 'ACTIVITY'),
              ne(chatMessages.messageType, 'NOTE')
            )
          )
          .orderBy(desc(chatMessages.createdAt))
          .limit(1);
        if (latestMsgRows[0]?.id === msg.id) {
          await db
            .update(conversations)
            .set({
              lastMessage: newBody,
              updatedAt: new Date(),
            })
            .where(eq(conversations.id, convRow.conv.id));
        }
      }

      liveEvents.emit('conversations:update', { conversationId: convRow.conv.id }, companyId);
      return reply.send({ success: true, data: updatedMsg || { ...msg, body: newBody, metadataJson: serializedMeta } });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err?.message || 'Gagal mengubah pesan' });
    }
  });

  // DELETE a single message (scope=ME local CRM only | scope=EVERYONE revoke on WhatsApp + delete from CRM)
  fastify.delete('/:id/messages/:messageId', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
    Querystring: { scope?: string; session?: string };
    Body?: { scope?: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);

      const convRow = convRows[0];
      if (!convRow?.conv || !convRow.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const msgRows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, req.params.messageId),
            eq(chatMessages.conversationId, convRow.conv.id),
            eq(chatMessages.companyId, companyId)
          )
        )
        .limit(1);

      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }

      const rawScope = String(req.query?.scope || (req.body as any)?.scope || 'ME').toUpperCase().trim();
      const scope: 'ME' | 'EVERYONE' = rawScope === 'EVERYONE' ? 'EVERYONE' : 'ME';
      const isGroup = Boolean(
        convRow.conv.isGroup || convRow.conv.externalThreadId?.toLowerCase().endsWith('@g.us')
      );

      if (scope === 'EVERYONE') {
        if (msg.messageType === 'NOTE') {
          return reply.status(400).send({
            success: false,
            error: 'Catatan internal tidak dikirim ke pelanggan; gunakan Hapus Pribadi.',
          });
        }
        const convChannel = (msg.channel || convRow.conv.channel || 'WHATSAPP').toUpperCase();
        if (convChannel !== 'WHATSAPP') {
          return reply.status(400).send({
            success: false,
            error: `Tarik pesan untuk semua saat ini hanya didukung untuk WhatsApp (kanal ini: ${convChannel}). Gunakan Hapus Pribadi.`,
          });
        }
        if (!msg.wahaMessageId) {
          return reply.status(400).send({
            success: false,
            error: 'Pesan ini belum memiliki ID pesan WhatsApp yang terkirim. Gunakan Hapus Pribadi untuk menghapus dari CRM.',
          });
        }
        if (msg.direction !== 'OUTBOUND' && !isGroup) {
          return reply.status(400).send({
            success: false,
            error: 'Pada chat pribadi, hanya pesan keluar Anda yang bisa ditarik untuk semua orang. Gunakan Hapus Pribadi.',
          });
        }

        const targetWa = await resolveWhatsAppTarget(convRow.conv, convRow.contact);
        if (!targetWa) {
          return reply.status(400).send({
            success: false,
            error: 'Target nomor/ID WhatsApp tidak ditemukan untuk menarik pesan.',
          });
        }

        const targetSession =
          msg.wahaSession ||
          req.query?.session?.trim() ||
          (req.body as any)?.session?.trim() ||
          convRow.conv.wahaSession ||
          undefined;

        const revokeResult = await wahaService.deleteMessage(
          targetWa,
          msg.wahaMessageId,
          targetSession
        );
        if (!revokeResult.success) {
          return reply.status(400).send({
            success: false,
            error: revokeResult.error || 'Gagal menarik pesan dari WhatsApp (WAHA).',
          });
        }
      }

      // Preserve audit trail: soft delete by updating metadataJson with revoked status
      const currentUser = await getCurrentAuthUser(req);
      const revokedBy = currentUser?.name || 'CS';
      const revokedAt = new Date().toISOString();

      let prevMeta: Record<string, any> = {};
      if (msg.metadataJson) {
        try {
          prevMeta = JSON.parse(msg.metadataJson);
        } catch {
          prevMeta = {};
        }
      }

      const updatedMeta = {
        ...prevMeta,
        revoked: true,
        revokedAt,
        revokedBy,
        revokeScope: scope,
      };

      const [updatedMsg] = await db
        .update(chatMessages)
        .set({
          metadataJson: JSON.stringify(updatedMeta),
        })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      const remainingLatest = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.conversationId, convRow.conv.id),
            ne(chatMessages.messageType, 'NOTE'),
            ne(chatMessages.messageType, 'ACTIVITY')
          )
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(1);

      await recordConversationActivity({
        companyId,
        conversationId: convRow.conv.id,
        contactId: convRow.conv.contactId,
        wahaSession: convRow.conv.wahaSession,
        channel: convRow.conv.channel,
        actorId: currentUser?.id,
        actorName: revokedBy,
        actorRole: currentUser?.roleName,
        action: 'MESSAGE_REVOKED',
        summary:
          scope === 'EVERYONE'
            ? `menarik pesan untuk semua (WhatsApp & CRM)`
            : `menghapus pesan di CRM`,
        detail: { targetMessageId: msg.id, scope },
      });

      const nextLast = remainingLatest[0];
      let nextLastBody: string | null = null;
      if (nextLast) {
        let meta: any = {};
        if (nextLast.metadataJson) {
          try {
            meta = JSON.parse(nextLast.metadataJson);
          } catch { }
        }
        if (meta?.revoked) {
          nextLastBody = meta.revokeScope === 'EVERYONE' ? '🚫 Pesan ditarik' : '🚫 Pesan dihapus';
        } else {
          nextLastBody = nextLast.body;
        }
      }

      await db
        .update(conversations)
        .set({
          lastMessage: nextLastBody,
          lastMessageAt: nextLast ? nextLast.createdAt : null,
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, convRow.conv.id));

      liveEvents.emit('conversations:update', { conversationId: convRow.conv.id }, companyId);

      return reply.send({
        success: true,
        data: {
          deletedId: msg.id,
          revokedId: msg.id,
          scope,
          message: updatedMsg || { ...msg, metadataJson: JSON.stringify(updatedMeta) },
        },
      });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST react with an emoji to a message inside conversation
  fastify.post('/:id/messages/:messageId/reaction', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
    Body: { emoji?: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const convRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
        .limit(1);
      const convRow = convRows[0];
      if (!convRow?.conv || !convRow.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
      }

      const msgRows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, req.params.messageId),
            eq(chatMessages.conversationId, convRow.conv.id),
            eq(chatMessages.companyId, companyId)
          )
        )
        .limit(1);
      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }

      const emoji = String(req.body?.emoji ?? '').trim();
      let prevMeta: Record<string, any> = {};
      if (msg.metadataJson) {
        try {
          prevMeta = JSON.parse(msg.metadataJson);
        } catch {
          prevMeta = {};
        }
      }
      const prevReactions: Array<any> = Array.isArray(prevMeta.reactions) ? prevMeta.reactions : [];
      const currentCsReaction = prevReactions.find((r) => r && r.actor === 'CS' && r.isOutbound);
      const effectiveEmoji =
        emoji && currentCsReaction?.emoji === emoji ? '' : emoji;

      const convChannel = (msg.channel || convRow.conv.channel || 'WHATSAPP').toUpperCase();
      if (convChannel === 'WHATSAPP' && msg.wahaMessageId) {
        const targetWa = await resolveWhatsAppTarget(convRow.conv, convRow.contact);
        if (targetWa) {
          const targetSession =
            req.body?.session?.trim() || msg.wahaSession || convRow.conv.wahaSession || undefined;
          const reactRes = await wahaService.sendReaction(
            targetWa,
            { messageId: msg.wahaMessageId, reaction: effectiveEmoji },
            targetSession
          );
          if (!reactRes.success) {
            return reply.status(400).send({
              success: false,
              error: reactRes.error || 'Gagal mengirim reaksi emoji ke WhatsApp',
            });
          }
        }
      }

      const nextReactions = prevReactions.filter((r) => !(r && r.actor === 'CS' && r.isOutbound));
      if (effectiveEmoji) {
        const currentActor = await getCurrentAuthUser(req);
        nextReactions.push({
          emoji: effectiveEmoji,
          actor: 'CS',
          actorName: currentActor?.name || 'Tim CS',
          isOutbound: true,
        });
      }

      const [updatedMsg] = await db
        .update(chatMessages)
        .set({
          metadataJson: JSON.stringify({ ...prevMeta, reactions: nextReactions }),
        })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      liveEvents.emit('conversations:update', { conversationId: convRow.conv.id }, companyId);
      return reply.send({ success: true, data: updatedMsg });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST Forward message to another conversation
  fastify.post('/:id/messages/forward', async (req: FastifyRequest<{
    Params: { id: string };
    Body: {
      sourceMessageId: string;
      targetConversationId?: string;
      session?: string;
    };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const targetConvId = req.body?.targetConversationId || req.params.id;
      const sourceMsgId = String(req.body?.sourceMessageId || '').trim();
      if (!sourceMsgId) {
        return reply.status(400).send({ success: false, error: 'ID pesan sumber wajib diisi' });
      }

      const sourceMsgRows = await db
        .select()
        .from(chatMessages)
        .where(and(eq(chatMessages.id, sourceMsgId), eq(chatMessages.companyId, companyId)))
        .limit(1);
      const sourceMsg = sourceMsgRows[0];
      if (!sourceMsg) {
        return reply.status(404).send({ success: false, error: 'Pesan sumber tidak ditemukan' });
      }

      const targetConvRows = await db
        .select({ conv: conversations, contact: contacts })
        .from(conversations)
        .leftJoin(contacts, eq(conversations.contactId, contacts.id))
        .where(and(eq(conversations.id, targetConvId), eq(conversations.companyId, companyId)))
        .limit(1);
      const targetConv = targetConvRows[0];
      if (!targetConv?.conv || !targetConv.contact) {
        return reply.status(404).send({ success: false, error: 'Percakapan tujuan tidak ditemukan' });
      }

      const authUser = await getCurrentAuthUser(req);
      const session = req.body?.session?.trim() || targetConv.conv.wahaSession || sourceMsg.wahaSession || undefined;

      let sourceMeta: any = {};
      if (sourceMsg.metadataJson) {
        try { sourceMeta = JSON.parse(sourceMsg.metadataJson); } catch { }
      }

      const normalizedForward = await normalizeOutboundBodyAndMentions({
        companyId,
        bodyText: sourceMsg.body || '',
        rawMentions: Array.isArray(sourceMeta?.mentions) ? sourceMeta.mentions : undefined,
        sessionName: session,
      });
      let wahaMsgId: string | null = null;
      let forwardError: string | null = null;

      const targetWa = await resolveWhatsAppTarget(targetConv.conv, targetConv.contact);
      if (targetWa && sourceMsg.wahaMessageId) {
        const fwRes = await wahaService.forwardMessage(targetWa, sourceMsg.wahaMessageId, session);
        if (fwRes.success && fwRes.messageId) {
          wahaMsgId = fwRes.messageId;
        } else {
          forwardError = fwRes.error || null;
        }
      }

      if (targetWa && !wahaMsgId && normalizedForward.bodyText) {
        const fallbackSend = sourceMsg.mediaUrl
          ? await (async () => {
            const loaded = await readUploadedMediaAsDataUri(sourceMsg.mediaUrl!).catch(() => null);
            if (loaded?.dataUri) {
              return wahaService.sendMediaMessage(
                targetWa,
                {
                  base64: loaded.dataUri,
                  mimetype: loaded.mimetype || 'application/octet-stream',
                  filename: sourceMsg.mediaName || 'attachment',
                  caption: normalizedForward.bodyText,
                  mentions:
                    normalizedForward.mentions.length > 0 ? normalizedForward.mentions : undefined,
                },
                session
              );
            }
            return wahaService.sendTextMessage(targetWa, normalizedForward.bodyText, session, {
              mentions:
                normalizedForward.mentions.length > 0 ? normalizedForward.mentions : undefined,
            });
          })()
          : await wahaService.sendTextMessage(targetWa, normalizedForward.bodyText, session, {
            mentions:
              normalizedForward.mentions.length > 0 ? normalizedForward.mentions : undefined,
          });
        if (fallbackSend.success && fallbackSend.messageId) {
          wahaMsgId = fallbackSend.messageId;
          forwardError = null;
        } else if (!forwardError) {
          forwardError = fallbackSend.error || null;
        }
      }

      const newMeta = {
        ...sourceMeta,
        ...(normalizedForward.mentions.length > 0 ? { mentions: normalizedForward.mentions } : {}),
        sentVia: 'CRM',
        actorName: authUser?.name || 'Tim CS',
        forwarded: true,
        forwardingScore: Number(sourceMeta?.forwardingScore || 0) + 1,
        forwardedFromSender: sourceMsg.senderName || (sourceMsg.direction === 'OUTBOUND' ? (authUser?.name || 'Anda') : targetConv.contact.namaLengkap),
      };

      const now = new Date();
      const newMsgId = crypto.randomUUID();
      const persistedForwardBody = normalizedForward.bodyText || sourceMsg.body;
      const [insertedMsg] = await db
        .insert(chatMessages)
        .values({
          id: newMsgId,
          companyId,
          conversationId: targetConv.conv.id,
          contactId: targetConv.contact.id,
          direction: 'OUTBOUND',
          messageType: sourceMsg.messageType || 'TEXT',
          senderName: authUser?.name || 'Tim CS',
          body: persistedForwardBody,
          mediaUrl: sourceMsg.mediaUrl,
          mediaType: sourceMsg.mediaType,
          mediaName: sourceMsg.mediaName,
          metadataJson: JSON.stringify(newMeta),
          wahaSession: session || null,
          wahaMessageId: wahaMsgId,
          status: 'SENT',
          ackStatus: 1,
          sentAt: now,
          createdAt: now,
        })
        .returning();

      await db
        .update(conversations)
        .set({
          lastMessage: persistedForwardBody || '[Pesan Diteruskan]',
          lastMessageAt: now,
          updatedAt: now,
        })
        .where(eq(conversations.id, targetConv.conv.id));

      liveEvents.emit('conversations:update', { conversationId: targetConv.conv.id }, companyId);
      const fwdMentionMap = await resolveMessageMentions({
        companyId,
        messages: [insertedMsg],
      });
      const enrichedForward = {
        ...insertedMsg,
        ...(fwdMentionMap.get(insertedMsg.id)?.length
          ? { mentionedContacts: fwdMentionMap.get(insertedMsg.id) }
          : {}),
      };
      return reply.send({ success: true, data: enrichedForward, warning: forwardError });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // POST Toggle Pin message in conversation with duration & WhatsApp sync
  fastify.post('/:id/messages/:messageId/pin', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
    Body?: { duration?: number; unpin?: boolean };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const currentUser = await getCurrentAuthUser(req);
      const [msgRows, convRows] = await Promise.all([
        db
          .select()
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, req.params.messageId),
              eq(chatMessages.conversationId, req.params.id),
              eq(chatMessages.companyId, companyId)
            )
          )
          .limit(1),
        db
          .select({ conv: conversations, contact: contacts })
          .from(conversations)
          .leftJoin(contacts, eq(conversations.contactId, contacts.id))
          .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
          .limit(1),
      ]);
      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }
      const convRow = convRows[0];

      let meta: any = {};
      if (msg.metadataJson) {
        try { meta = JSON.parse(msg.metadataJson); } catch { }
      }

      const explicitUnpin = req.body?.unpin === true;
      const isPinned = explicitUnpin ? false : (req.body?.duration ? true : !Boolean(meta.isPinned));
      const durationSeconds = req.body?.duration && req.body.duration > 0 ? Number(req.body.duration) : 604800; // default 7 days
      const pinExpiresAt = isPinned ? new Date(Date.now() + durationSeconds * 1000).toISOString() : null;

      const updatedMeta = {
        ...meta,
        isPinned,
        pinnedAt: isPinned ? new Date().toISOString() : null,
        pinnedBy: isPinned ? currentUser?.name || 'CS' : null,
        pinDuration: isPinned ? durationSeconds : null,
        pinExpiresAt,
      };

      const [updatedMsg] = await db
        .update(chatMessages)
        .set({ metadataJson: JSON.stringify(updatedMeta) })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      // Sync to WhatsApp via WAHA if message has wahaMessageId and channel is WHATSAPP
      let wahaWarning: string | undefined;
      if (convRow?.conv?.channel === 'WHATSAPP' && msg.wahaMessageId) {
        const targetChat = convRow.conv.externalThreadId || convRow.contact?.nomorWhatsapp;
        const session = msg.wahaSession || convRow.conv.wahaSession || undefined;
        if (targetChat) {
          try {
            if (isPinned) {
              const pinRes = await wahaService.pinMessage(targetChat, msg.wahaMessageId, durationSeconds, session);
              if (!pinRes.success && !pinRes.unsupportedFeature) {
                wahaWarning = `Pesan disematkan di CRM, namun sinkronisasi WhatsApp gagal: ${pinRes.error}`;
              }
            } else {
              const unpinRes = await wahaService.unpinMessage(targetChat, msg.wahaMessageId, session);
              if (!unpinRes.success && !unpinRes.unsupportedFeature) {
                wahaWarning = `Sematan dilepas di CRM, namun sinkronisasi WhatsApp gagal: ${unpinRes.error}`;
              }
            }
          } catch (syncErr: any) {
            wahaWarning = `Sinkronisasi sematan WhatsApp mengalami kendala: ${syncErr?.message}`;
          }
        }
      }

      const mentionMap = await resolveMessageMentions({
        companyId,
        messages: [updatedMsg],
      });
      const enrichedMsg = {
        ...updatedMsg,
        mentionedContacts: mentionMap.get(updatedMsg.id) || [],
      };

      await recordConversationActivity({
        companyId,
        conversationId: req.params.id,
        contactId: msg.contactId,
        wahaSession: msg.wahaSession || convRow?.conv?.wahaSession,
        channel: convRow?.conv?.channel,
        actorId: currentUser?.id,
        actorName: currentUser?.name || currentUser?.email || 'Agent',
        actorRole: currentUser?.roleName,
        action: isPinned ? 'MESSAGE_PINNED' : 'MESSAGE_UNPINNED',
        summary: isPinned
          ? `menyematkan pesan (${durationSeconds >= 2592000 ? '30 hari' : durationSeconds >= 604800 ? '7 hari' : '24 jam'})`
          : `melepas sematan pesan`,
        detail: { targetMessageId: msg.id, isPinned, durationSeconds: isPinned ? durationSeconds : null },
      });

      liveEvents.emit('conversations:update', { conversationId: req.params.id }, companyId);
      return reply.send({ success: true, isPinned, data: enrichedMsg, warning: wahaWarning });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // POST Toggle Star message in conversation with WhatsApp sync
  fastify.post('/:id/messages/:messageId/star', async (req: FastifyRequest<{
    Params: { id: string; messageId: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const [msgRows, convRows] = await Promise.all([
        db
          .select()
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, req.params.messageId),
              eq(chatMessages.conversationId, req.params.id),
              eq(chatMessages.companyId, companyId)
            )
          )
          .limit(1),
        db
          .select({ conv: conversations, contact: contacts })
          .from(conversations)
          .leftJoin(contacts, eq(conversations.contactId, contacts.id))
          .where(and(eq(conversations.id, req.params.id), eq(conversations.companyId, companyId)))
          .limit(1),
      ]);
      const msg = msgRows[0];
      if (!msg) {
        return reply.status(404).send({ success: false, error: 'Pesan tidak ditemukan' });
      }
      const convRow = convRows[0];

      let meta: any = {};
      if (msg.metadataJson) {
        try { meta = JSON.parse(msg.metadataJson); } catch { }
      }
      const isStarred = !Boolean(meta.isStarred);
      const updatedMeta = {
        ...meta,
        isStarred,
        starredAt: isStarred ? new Date().toISOString() : null,
      };

      const [updatedMsg] = await db
        .update(chatMessages)
        .set({ metadataJson: JSON.stringify(updatedMeta) })
        .where(eq(chatMessages.id, msg.id))
        .returning();

      // Sync star to WhatsApp via WAHA if message has wahaMessageId and channel is WHATSAPP
      let wahaWarning: string | undefined;
      if (convRow?.conv?.channel === 'WHATSAPP' && msg.wahaMessageId) {
        const targetChat = convRow.conv.externalThreadId || convRow.contact?.nomorWhatsapp;
        const session = msg.wahaSession || convRow.conv.wahaSession || undefined;
        if (targetChat) {
          try {
            const starRes = await wahaService.starMessage(targetChat, msg.wahaMessageId, isStarred, session);
            if (!starRes.success && !starRes.unsupportedFeature) {
              wahaWarning = `Status bintang di CRM diperbarui, namun sinkronisasi WhatsApp gagal: ${starRes.error}`;
            }
          } catch (syncErr: any) {
            wahaWarning = `Sinkronisasi bintang WhatsApp mengalami kendala: ${syncErr?.message}`;
          }
        }
      }

      const mentionMap = await resolveMessageMentions({
        companyId,
        messages: [updatedMsg],
      });
      const enrichedMsg = {
        ...updatedMsg,
        mentionedContacts: mentionMap.get(updatedMsg.id) || [],
      };

      const currentUser = await getCurrentAuthUser(req);
      await recordConversationActivity({
        companyId,
        conversationId: req.params.id,
        contactId: msg.contactId,
        wahaSession: msg.wahaSession || convRow?.conv?.wahaSession,
        channel: convRow?.conv?.channel,
        actorId: currentUser?.id,
        actorName: currentUser?.name || currentUser?.email || 'Agent',
        actorRole: currentUser?.roleName,
        action: isStarred ? 'MESSAGE_STARRED' : 'MESSAGE_UNSTARRED',
        summary: isStarred ? `menandai pesan dengan bintang` : `menghapus bintang pesan`,
        detail: { targetMessageId: msg.id, isStarred },
      });

      liveEvents.emit('conversations:update', { conversationId: req.params.id }, companyId);
      return reply.send({ success: true, isStarred, data: enrichedMsg, warning: wahaWarning });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  async function resolveGroupContext(
    conversationId: string,
    companyId: string,
    requestedSession?: string
  ) {
    const convRows = await db
      .select({ conv: conversations, contact: contacts })
      .from(conversations)
      .leftJoin(contacts, eq(conversations.contactId, contacts.id))
      .where(and(eq(conversations.id, conversationId), eq(conversations.companyId, companyId)))
      .limit(1);
    const row = convRows[0];
    if (!row?.conv) {
      return { ok: false as const, error: 'Percakapan tidak ditemukan', status: 404 as const };
    }
    let groupJid = row.conv.externalThreadId?.trim() || '';
    if (!groupJid && row.contact?.id) {
      const idRows = await db
        .select({ externalId: contactIdentities.externalId })
        .from(contactIdentities)
        .where(
          and(
            eq(contactIdentities.companyId, companyId),
            eq(contactIdentities.contactId, row.contact.id),
            eq(contactIdentities.channel, 'WHATSAPP'),
            ilike(contactIdentities.externalId, '%@g.us')
          )
        )
        .limit(1);
      groupJid = idRows[0]?.externalId?.trim() || '';
    }
    const isGroup = Boolean(row.conv.isGroup || groupJid.toLowerCase().endsWith('@g.us'));
    if (!isGroup) {
      return { ok: false as const, error: 'Percakapan bukan grup WhatsApp', status: 400 as const };
    }
    if (!groupJid.toLowerCase().endsWith('@g.us')) {
      return { ok: false as const, error: 'JID grup WhatsApp (@g.us) belum tersimpan pada percakapan ini', status: 400 as const };
    }
    return {
      ok: true as const,
      conv: row.conv,
      contact: row.contact,
      groupJid,
      session: requestedSession?.trim() || row.conv.wahaSession || undefined,
    };
  }

  // PUT update group subject
  fastify.put('/:id/group/subject', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { subject: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.body?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const subject = String(req.body?.subject || '').trim();
      const res = await wahaService.updateGroupSubject(ctx.groupJid, subject, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      await db.update(conversations).set({ contextTitle: subject, pushName: subject, updatedAt: new Date() }).where(eq(conversations.id, ctx.conv.id));
      if (ctx.contact) {
        await db.update(contacts).set({ namaLengkap: subject, updatedAt: new Date() }).where(eq(contacts.id, ctx.contact.id));
      }
      liveEvents.emit('conversations:update', { conversationId: ctx.conv.id }, companyId);
      return reply.send({ success: true, subject });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // PUT update group description
  fastify.put('/:id/group/description', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { description: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.body?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const desc = String(req.body?.description || '').trim();
      const res = await wahaService.updateGroupDescription(ctx.groupJid, desc, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      if (ctx.contact) {
        await db.update(contacts).set({ profileAbout: desc, updatedAt: new Date() }).where(eq(contacts.id, ctx.contact.id));
      }
      liveEvents.emit('conversations:update', { conversationId: ctx.conv.id }, companyId);
      return reply.send({ success: true, description: desc });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // POST update group picture
  fastify.post('/:id/group/picture', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { file: string; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.body?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const file = String(req.body?.file || '').trim();
      if (!file) return reply.status(400).send({ success: false, error: 'Berkas gambar wajib diisi' });
      const res = await wahaService.updateGroupPicture(ctx.groupJid, file, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      liveEvents.emit('conversations:update', { conversationId: ctx.conv.id }, companyId);
      return reply.send({ success: true });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // GET group invite code
  fastify.get('/:id/group/invite-code', async (req: FastifyRequest<{
    Params: { id: string };
    Querystring: { session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.query?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const res = await wahaService.getGroupInviteCode(ctx.groupJid, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      return reply.send(res);
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // POST revoke group invite code
  fastify.post('/:id/group/invite-code/revoke', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.body?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const res = await wahaService.revokeGroupInviteCode(ctx.groupJid, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      return reply.send(res);
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // POST add participants to group
  fastify.post('/:id/group/participants/add', async (req: FastifyRequest<{
    Params: { id: string };
    Body: { participants: string[]; session?: string };
  }>, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const ctx = await resolveGroupContext(req.params.id, companyId, req.body?.session);
      if (!ctx.ok) return reply.status(ctx.status).send({ success: false, error: ctx.error });
      const parts = Array.isArray(req.body?.participants) ? req.body.participants : [];
      const res = await wahaService.addGroupParticipants(ctx.groupJid, parts, ctx.session);
      if (!res.success) {
        return reply.status(400).send({ success: false, error: res.error });
      }
      liveEvents.emit('conversations:update', { conversationId: ctx.conv.id }, companyId);
      return reply.send({ success: true });
    } catch (err: any) {
      return reply.status(500).send({ success: false, error: err.message });
    }
  });

  // GET media assets for current conversation or currently opened channel/session
  fastify.get<{
    Querystring: {
      scope?: 'conversation' | 'session';
      conversationId?: string;
      channel?: string;
      wahaSession?: string;
      channelAccountId?: string;
      type?: 'all' | 'recording' | 'video' | 'image' | 'audio' | 'document';
      limit?: string;
    };
  }>(
    '/media-assets',
    { preHandler: requirePermission('conversations') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const scope = req.query?.scope === 'session' ? 'session' : 'conversation';
        const conversationId = String(req.query?.conversationId || '').trim();
        const typeFilter = String(req.query?.type || 'all').toLowerCase();
        const rawLimit = Number.parseInt(String(req.query?.limit || '120'), 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 250) : 120;

        let targetChannel = String(req.query?.channel || '').trim().toUpperCase();
        let targetWahaSession = String(req.query?.wahaSession || '').trim();
        let targetChannelAccountId = String(req.query?.channelAccountId || '').trim();

        if (conversationId) {
          const [convRow] = await db
            .select({
              id: conversations.id,
              channel: conversations.channel,
              wahaSession: conversations.wahaSession,
              channelAccountId: conversations.channelAccountId,
            })
            .from(conversations)
            .where(and(eq(conversations.id, conversationId), eq(conversations.companyId, companyId)))
            .limit(1);

          if (!convRow && scope === 'conversation') {
            return reply.status(404).send({ success: false, error: 'Percakapan tidak ditemukan' });
          }
          if (convRow) {
            if (!targetChannel) targetChannel = String(convRow.channel || '').toUpperCase();
            if (!targetWahaSession && convRow.wahaSession) {
              targetWahaSession = convRow.wahaSession;
            }
            if (!targetChannelAccountId && convRow.channelAccountId) {
              targetChannelAccountId = convRow.channelAccountId;
            }
          }
        }

        if (scope === 'conversation' && !conversationId) {
          return reply.send({ success: true, data: { items: [], scope, channel: targetChannel || null } });
        }

        const msgWhereConditions: any[] = [
          eq(chatMessages.companyId, companyId),
          isNotNull(chatMessages.mediaUrl),
        ];

        if (scope === 'conversation') {
          msgWhereConditions.push(eq(chatMessages.conversationId, conversationId));
        } else {
          if (targetChannel) {
            msgWhereConditions.push(eq(conversations.channel, targetChannel));
          }
          if (targetChannelAccountId) {
            msgWhereConditions.push(eq(conversations.channelAccountId, targetChannelAccountId));
          } else if (targetWahaSession) {
            msgWhereConditions.push(eq(conversations.wahaSession, targetWahaSession));
          }
        }

        const rows = await db
          .select({
            id: chatMessages.id,
            conversationId: chatMessages.conversationId,
            messageType: chatMessages.messageType,
            direction: chatMessages.direction,
            channel: chatMessages.channel,
            wahaSession: chatMessages.wahaSession,
            senderName: chatMessages.senderName,
            body: chatMessages.body,
            mediaUrl: chatMessages.mediaUrl,
            mediaType: chatMessages.mediaType,
            mediaName: chatMessages.mediaName,
            metadataJson: chatMessages.metadataJson,
            createdAt: chatMessages.createdAt,
            convIsGroup: conversations.isGroup,
            convDisplayName: conversations.channelDisplayName,
            convPushName: conversations.pushName,
            convExcludeFromMetrics: conversations.excludeFromMetrics,
            contactName: contacts.namaLengkap,
            contactNick: contacts.namaPanggilan,
            contactPhone: contacts.nomorWhatsapp,
            accountName: channelAccounts.name,
          })
          .from(chatMessages)
          .innerJoin(conversations, eq(chatMessages.conversationId, conversations.id))
          .leftJoin(contacts, eq(chatMessages.contactId, contacts.id))
          .leftJoin(channelAccounts, eq(conversations.channelAccountId, channelAccounts.id))
          .where(and(...msgWhereConditions))
          .orderBy(desc(chatMessages.createdAt))
          .limit(limit * 2);

        const items = [];
        for (const row of rows) {
          const mediaUrl = String(row.mediaUrl || '').trim();
          if (!mediaUrl) continue;

          let meta: Record<string, any> = {};
          if (row.metadataJson) {
            try {
              const parsed = JSON.parse(row.metadataJson);
              if (parsed && typeof parsed === 'object') meta = parsed;
            } catch {
              // ignore invalid metadata
            }
          }

          if (meta.isDeleted || meta.revoked) continue;

          const isCallRecording = Boolean(
            row.messageType === 'CALL' || meta.kind === 'CALL' || meta.recordingUrl
          );
          const rawType = String(row.mediaType || '').toLowerCase();
          const mimeType =
            String(meta.recordingMimeType || meta.mimeType || inferMimeFromFilename(row.mediaName || mediaUrl) || '') ||
            null;
          let assetCategory: 'recording' | 'video' | 'image' | 'audio' | 'document' = 'document';
          if (isCallRecording) {
            assetCategory = 'recording';
          } else if (rawType === 'image' || mimeType?.startsWith('image/')) {
            assetCategory = 'image';
          } else if (rawType === 'video' || mimeType?.startsWith('video/')) {
            assetCategory = 'video';
          } else if (rawType === 'audio' || mimeType?.startsWith('audio/')) {
            assetCategory = 'audio';
          } else {
            assetCategory = 'document';
          }

          if (typeFilter && typeFilter !== 'all' && assetCategory !== typeFilter) {
            continue;
          }

          const displayTitle = row.convIsGroup
            ? row.convDisplayName || row.contactName || 'Grup'
            : row.contactName || row.convPushName || row.convDisplayName || row.contactPhone || 'Pelanggan';

          items.push({
            id: row.id,
            conversationId: row.conversationId,
            contactName: displayTitle,
            isGroup: Boolean(row.convIsGroup),
            evaluated: !row.convExcludeFromMetrics && !row.convIsGroup,
            channel: row.channel,
            wahaSession: row.wahaSession || null,
            channelAccountName: row.accountName || null,
            messageType: row.messageType,
            direction: row.direction as 'INBOUND' | 'OUTBOUND',
            senderName: row.senderName || null,
            body: row.body || null,
            mediaUrl,
            mediaType: row.mediaType || (mimeType?.startsWith('video/') ? 'video' : mimeType?.startsWith('audio/') ? 'audio' : null),
            mediaName: row.mediaName || meta.recordingFileName || null,
            mimeType,
            assetCategory,
            isCallRecording,
            recordingMediaKind:
              meta.recordingMediaKind === 'video' || rawType === 'video' ? 'video' : 'audio',
            callDurationSec:
              typeof meta.recordingDurationSec === 'number'
                ? meta.recordingDurationSec
                : typeof meta.durationSec === 'number'
                ? meta.durationSec
                : null,
            callId: meta.callId || null,
            createdAt: row.createdAt.toISOString(),
          });

          if (items.length >= limit) break;
        }

        return reply.send({
          success: true,
          data: {
            items,
            scope,
            channel: targetChannel || null,
            wahaSession: targetWahaSession || null,
            channelAccountId: targetChannelAccountId || null,
          },
        });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );
}
