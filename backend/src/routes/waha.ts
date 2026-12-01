import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { and, desc, eq, gte, inArray, like, lt, ne, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  campaignRecipients,
  campaigns,
  chatMessages,
  contactIdentities,
  contacts,
  conversations,
  scheduledPosts,
} from '../db/schema';
import { upsertWhatsappStatusView } from '../services/post.service';
import {
  extractWahaVerification,
  parseVCardString,
  WahaLocationData,
  wahaService,
  WahaSharedContactItem,
} from '../services/waha.service';
import { licenseService } from '../services/license.service';
import { liveEvents } from '../services/events.service';
import { runWithCompany } from '../services/tenantContext';
import {
  fromWahaChatId,
  isPersonalWahaJid,
  isPhoneWahaJid,
  normalizePhoneNumber,
} from '../services/phone.utils';
import { handleInboundAutomation } from '../services/automation.service';
import { getRequestCompanyId, requirePermission } from './auth';
import { saveBase64MediaFile, saveMediaBufferFile } from './media';
import { syncWhatsAppProfile } from '../services/profile.service';
import { SessionIdentityService } from '../services/sessionIdentity.service';
import { callService } from '../services/call.service';
import crypto from 'crypto';

const webhookKeyLocks = new Map<string, Promise<void>>();

async function withWebhookKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = webhookKeyLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.then(() => gate);
  webhookKeyLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (webhookKeyLocks.get(key) === chained) {
      webhookKeyLocks.delete(key);
    }
  }
}

function isPgUniqueViolation(err: any): boolean {
  const code = String(err?.code || err?.cause?.code || '');
  const msg = String(err?.message || err?.cause?.message || '').toLowerCase();
  return code === '23505' || msg.includes('duplicate key value violates unique constraint');
}

export function resolveRequestPublicBase(req: FastifyRequest): string | null {
  const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const rawPrefix = String(req.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
  let appPrefix =
    rawPrefix && /^\/app\/[^/]+/i.test(rawPrefix) ? rawPrefix.replace(/\/+$/, '') : '';

  if (fwdHost) {
    const proto = fwdProto || (req.protocol === 'https' ? 'https' : 'http');
    if (!appPrefix) {
      const ref = String(req.headers.referer || '').trim();
      const match = ref.match(/https?:\/\/[^/]+(\/app\/[^/]+)/i);
      if (match) appPrefix = match[1];
    }
    return `${proto}://${fwdHost}${appPrefix}`;
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const u = new URL(referer);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        const match = u.pathname.match(/^(\/app\/[^/]+)/i);
        return `${u.origin}${match ? match[1] : appPrefix}`;
      }
    } catch {
      // ignore invalid referer
    }
  }

  const host = String(req.headers.host || '').trim();
  if (!host) return null;
  const proto = fwdProto || (req.protocol === 'https' ? 'https' : 'http');
  return `${proto}://${host}${appPrefix}`;
}

export function isWahaFromMe(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.fromMe === true || payload.fromMe === 'true') return true;
  if (
    payload._data?.isFromMe === true ||
    payload._data?.key?.fromMe === true ||
    payload._data?.Info?.IsFromMe === true ||
    payload._data?.Info?.isFromMe === true ||
    payload._data?.Info?.MessageSource?.IsFromMe === true
  ) {
    return true;
  }
  if (typeof payload.id === 'string' && payload.id.startsWith('true_')) return true;
  if (typeof payload.id?._serialized === 'string' && payload.id._serialized.startsWith('true_')) {
    return true;
  }
  if (payload.id?.fromMe === true) return true;
  return false;
}

export function unwrapWahaProtoMessage(rawMsg: any): Record<string, any> {
  let cur = rawMsg;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth++) {
    const inner =
      cur.deviceSentMessage?.message ||
      cur.deviceSentMessage?.Message ||
      cur.DeviceSentMessage?.message ||
      cur.DeviceSentMessage?.Message ||
      cur.ephemeralMessage?.message ||
      cur.ephemeralMessage?.Message ||
      cur.EphemeralMessage?.message ||
      cur.EphemeralMessage?.Message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessage?.Message ||
      cur.ViewOnceMessage?.message ||
      cur.ViewOnceMessage?.Message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2?.Message ||
      cur.ViewOnceMessageV2?.message ||
      cur.ViewOnceMessageV2?.Message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.viewOnceMessageV2Extension?.Message ||
      cur.ViewOnceMessageV2Extension?.message ||
      cur.ViewOnceMessageV2Extension?.Message ||
      cur.documentWithCaptionMessage?.message ||
      cur.documentWithCaptionMessage?.Message ||
      cur.DocumentWithCaptionMessage?.message ||
      cur.DocumentWithCaptionMessage?.Message ||
      cur.editedMessage?.message?.protocolMessage?.editedMessage ||
      cur.editedMessage?.message ||
      cur.EditedMessage?.Message?.ProtocolMessage?.EditedMessage ||
      cur.EditedMessage?.Message;
    if (inner && typeof inner === 'object') {
      cur = inner;
      continue;
    }
    break;
  }
  return cur && typeof cur === 'object' ? cur : {};
}

export function extractWahaProtoMessage(payload: any): Record<string, any> {
  const raw =
    payload?._data?.message ||
    payload?._data?.Message ||
    payload?._data?.Info?.Message ||
    payload?.message;
  return unwrapWahaProtoMessage(raw);
}

export function extractDeviceSentDestinationJid(payload: any): string {
  const roots = [
    payload?._data?.message,
    payload?._data?.Message,
    payload?._data?.Info?.Message,
    payload?.message,
  ];
  for (const root of roots) {
    let cur = root;
    for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth++) {
      const dsm = cur.deviceSentMessage || cur.DeviceSentMessage;
      const dest =
        dsm?.destinationJid ||
        dsm?.DestinationJID ||
        dsm?.DestinationJid ||
        dsm?.destinationJID;
      if (typeof dest === 'string' && dest.trim()) return dest.trim();
      cur =
        cur.ephemeralMessage?.message ||
        cur.EphemeralMessage?.Message ||
        cur.viewOnceMessage?.message ||
        cur.ViewOnceMessage?.Message ||
        cur.viewOnceMessageV2?.message ||
        cur.ViewOnceMessageV2?.Message ||
        cur.deviceSentMessage?.message ||
        cur.DeviceSentMessage?.Message;
    }
  }
  return '';
}

function extractJidFromSerializedMessageId(payload: any): string {
  const candidates = [
    typeof payload?.id === 'string' ? payload.id : payload?.id?._serialized,
    payload?._data?.id?._serialized,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const match = raw.trim().match(/^(?:true|false)_([^_]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us))_[^_]+$/i);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

export function resolveInboundWahaTargetJid(
  payload: any,
  me?: { id?: string | null; lid?: string | null } | null,
  isFromMe?: boolean
): string {
  const fromMeFlag = isFromMe !== undefined ? isFromMe : isWahaFromMe(payload);
  if (!fromMeFlag) {
    return String(
      payload?.from ||
        payload?.chatId ||
        payload?._data?.Info?.Chat ||
        payload?._data?.key?.remoteJid ||
        ''
    ).trim();
  }

  const selfId = String(me?.id || '').trim();
  const selfLid = String(me?.lid || '').trim();
  const selfIdUser = selfId ? fromWahaChatId(selfId).toLowerCase() : '';
  const selfIdDigits = selfId && isPhoneWahaJid(selfId) ? normalizePhoneNumber(fromWahaChatId(selfId)) : '';
  const selfLidUser = selfLid ? fromWahaChatId(selfLid).toLowerCase() : '';

  const isSelfCandidate = (v: string): boolean => {
    const user = fromWahaChatId(v).toLowerCase();
    if (selfIdUser && user === selfIdUser) return true;
    if (selfLidUser && user === selfLidUser) return true;
    if (selfIdDigits && isPhoneWahaJid(v)) {
      const candDigits = normalizePhoneNumber(fromWahaChatId(v));
      if (candDigits && candDigits === selfIdDigits) return true;
    }
    return false;
  };

  const deviceDest = extractDeviceSentDestinationJid(payload);
  const embeddedIdJid = extractJidFromSerializedMessageId(payload);
  const candidates = [
    deviceDest,
    payload?.chatId,
    payload?._data?.Info?.Chat,
    payload?._data?.key?.remoteJid,
    payload?.to,
    payload?._data?.Info?.RecipientAlt,
    payload?._data?.key?.remoteJidAlt,
    embeddedIdJid,
    payload?.from,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v && v.toLowerCase() !== 'me');

  const groupCandidate = candidates.find((v) => v.toLowerCase().endsWith('@g.us'));
  if (groupCandidate) return groupCandidate;

  const nonSelfPersonal = candidates.find((v) => !isSelfCandidate(v) && isPersonalWahaJid(v));
  if (nonSelfPersonal) return nonSelfPersonal;

  const nonSelfCandidate = candidates.find((v) => !isSelfCandidate(v));
  return nonSelfCandidate || candidates[0] || '';
}

export function detectWahaOutboundOrigin(payload: any): {
  sentVia: 'WHATSAPP_WEB' | 'WHATSAPP_PHONE' | 'WHATSAPP_DEVICE' | 'WHATSAPP_API';
  label: string;
  deviceType: string;
} {
  const rawSource = String(payload?.source || '').trim().toLowerCase();
  const rawDevice = String(
    payload?.deviceType ||
      payload?._data?.deviceType ||
      payload?._data?.Info?.DeviceType ||
      payload?._data?.Info?.Platform ||
      payload?._data?.platform ||
      ''
  )
    .trim()
    .toLowerCase();

  const rawId = String(
    payload?._data?.Info?.ID ||
      payload?.id?.id ||
      payload?._data?.key?.id ||
      (typeof payload?.id === 'string' ? payload.id : payload?.id?._serialized || '')
  ).trim();
  const stanzaId = rawId.includes('_') ? rawId.split('_').pop() || rawId : rawId;

  if (/android/.test(rawDevice)) {
    return { sentVia: 'WHATSAPP_PHONE', label: 'WhatsApp HP (Android)', deviceType: rawDevice };
  }
  if (/ios|iphone|ipad/.test(rawDevice)) {
    return { sentVia: 'WHATSAPP_PHONE', label: 'WhatsApp HP (iOS)', deviceType: rawDevice };
  }
  if (/web|desktop|mac|win|linux|chrome|edge|firefox|safari/.test(rawDevice)) {
    return { sentVia: 'WHATSAPP_WEB', label: 'WhatsApp Web', deviceType: rawDevice };
  }
  if (/^3A[0-9A-F]{12,}$/i.test(stanzaId)) {
    return { sentVia: 'WHATSAPP_PHONE', label: 'WhatsApp HP (iOS)', deviceType: 'ios' };
  }
  if (/^3EB0[0-9A-F]{10,}$/i.test(stanzaId)) {
    return rawSource === 'app'
      ? { sentVia: 'WHATSAPP_WEB', label: 'WhatsApp Web / Tertaut', deviceType: 'web' }
      : { sentVia: 'WHATSAPP_DEVICE', label: 'WhatsApp Web / HP', deviceType: rawSource || 'web' };
  }
  if (rawSource === 'api') {
    return { sentVia: 'WHATSAPP_API', label: 'WAHA API Eksternal', deviceType: 'api' };
  }
  return {
    sentVia: 'WHATSAPP_DEVICE',
    label: 'WhatsApp HP / Web',
    deviceType: rawSource || 'device',
  };
}

export function extractWahaContextInfo(payload: any): Record<string, any> | null {
  if (!payload || typeof payload !== 'object') return null;
  const containers = [
    payload?._data?.message,
    payload?._data?.Message,
    payload?._data?.Info?.Message,
    payload?.message,
    payload?._data,
    payload,
  ];
  const msgKeys = [
    'extendedTextMessage',
    'ExtendedTextMessage',
    'imageMessage',
    'ImageMessage',
    'videoMessage',
    'VideoMessage',
    'documentMessage',
    'DocumentMessage',
    'documentWithCaptionMessage',
    'DocumentWithCaptionMessage',
    'audioMessage',
    'AudioMessage',
    'stickerMessage',
    'StickerMessage',
    'contactMessage',
    'ContactMessage',
    'contactsArrayMessage',
    'ContactsArrayMessage',
    'locationMessage',
    'LocationMessage',
    'liveLocationMessage',
    'LiveLocationMessage',
    'buttonsResponseMessage',
    'ButtonsResponseMessage',
    'listResponseMessage',
    'ListResponseMessage',
    'templateButtonReplyMessage',
    'TemplateButtonReplyMessage',
  ];
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    const unwrapped = unwrapWahaProtoMessage(container);
    const directCtx = container.contextInfo || container.ContextInfo || unwrapped.contextInfo || unwrapped.ContextInfo;
    if (directCtx && typeof directCtx === 'object') {
      return directCtx;
    }
    for (const key of msgKeys) {
      const inner = container[key] || unwrapped?.[key];
      const innerCtx = inner?.contextInfo || inner?.ContextInfo;
      if (innerCtx && typeof innerCtx === 'object') {
        return innerCtx;
      }
      const docNestedCtx =
        inner?.message?.documentMessage?.contextInfo ||
        inner?.Message?.DocumentMessage?.ContextInfo;
      if (docNestedCtx && typeof docNestedCtx === 'object') {
        return docNestedCtx;
      }
    }
  }
  return null;
}

export interface WahaQuoteInfo {
  quotedWahaId: string | null;
  quotedRawBody: string | null;
  quotedParticipant: string;
  quotedPushName: string;
  quotedFromMe: boolean;
}

export function extractWahaQuoteInfo(payload: any): WahaQuoteInfo {
  const ctxInfo = extractWahaContextInfo(payload);
  const rawReplyToId =
    typeof payload?.replyTo === 'string'
      ? payload.replyTo
      : typeof payload?.replyTo?.id === 'string'
      ? payload.replyTo.id
      : payload?.replyTo?.id?._serialized ||
        payload?.replyTo?.id?.id ||
        payload?.replyTo?.stanzaId ||
        payload?.replyTo?.stanzaID ||
        null;

  const quotedWahaIdCandidate =
    rawReplyToId ||
    payload?._data?.quotedStanzaID ||
    payload?._data?.quotedStanzaId ||
    payload?._data?.Info?.QuotedStanzaID ||
    ctxInfo?.stanzaId ||
    ctxInfo?.stanzaID ||
    ctxInfo?.StanzaID ||
    ctxInfo?.StanzaId ||
    null;

  const quotedWahaId =
    typeof quotedWahaIdCandidate === 'string' && quotedWahaIdCandidate.trim()
      ? quotedWahaIdCandidate.trim()
      : null;

  const rawQuotedNode =
    ctxInfo?.quotedMessage ||
    ctxInfo?.QuotedMessage ||
    payload?._data?.quotedMsg ||
    payload?._data?.QuotedMessage ||
    payload?._data?.Info?.QuotedMessage ||
    payload?.replyTo?._data?.message ||
    payload?.replyTo?._data?.Message ||
    payload?.replyTo?._data ||
    null;

  const quotedMsgNode =
    rawQuotedNode && typeof rawQuotedNode === 'object' ? unwrapWahaProtoMessage(rawQuotedNode) : null;

  const docNode =
    quotedMsgNode?.documentMessage ||
    quotedMsgNode?.DocumentMessage ||
    quotedMsgNode?.documentWithCaptionMessage?.message?.documentMessage ||
    quotedMsgNode?.DocumentWithCaptionMessage?.Message?.DocumentMessage ||
    null;

  const docFileName = String(docNode?.fileName || docNode?.FileName || docNode?.title || '').trim();

  const rawBodyCandidate =
    payload?.replyTo?.body ||
    payload?.replyTo?.text ||
    payload?._data?.quotedMsg?.body ||
    payload?._data?.quotedMsg?.caption ||
    quotedMsgNode?.conversation ||
    quotedMsgNode?.Conversation ||
    quotedMsgNode?.extendedTextMessage?.text ||
    quotedMsgNode?.ExtendedTextMessage?.Text ||
    quotedMsgNode?.imageMessage?.caption ||
    quotedMsgNode?.ImageMessage?.Caption ||
    quotedMsgNode?.videoMessage?.caption ||
    quotedMsgNode?.VideoMessage?.Caption ||
    docNode?.caption ||
    docNode?.Caption ||
    (docFileName ? `[Dokumen: ${docFileName}]` : null) ||
    (quotedMsgNode?.imageMessage || quotedMsgNode?.ImageMessage ? '[Gambar]' : null) ||
    (quotedMsgNode?.videoMessage || quotedMsgNode?.VideoMessage ? '[Video]' : null) ||
    (quotedMsgNode?.audioMessage || quotedMsgNode?.AudioMessage ? '[Audio]' : null) ||
    (quotedMsgNode?.stickerMessage || quotedMsgNode?.StickerMessage ? '[Stiker]' : null) ||
    (quotedMsgNode?.locationMessage || quotedMsgNode?.LocationMessage ? '[Lokasi]' : null) ||
    (quotedMsgNode?.contactMessage || quotedMsgNode?.ContactMessage ? '[Kontak]' : null) ||
    (quotedMsgNode?.pollCreationMessage || quotedMsgNode?.PollCreationMessage ? '[Polling]' : null) ||
    null;

  const quotedRawBody =
    typeof rawBodyCandidate === 'string' && rawBodyCandidate.trim() ? rawBodyCandidate.trim() : null;

  const quotedPushName = String(
    payload?.replyTo?.notifyName ||
      payload?.replyTo?.pushName ||
      payload?.replyTo?.senderName ||
      payload?.replyTo?._data?.notifyName ||
      payload?.replyTo?._data?.pushName ||
      payload?._data?.quotedMsg?.notifyName ||
      payload?._data?.quotedMsg?.pushName ||
      ''
  ).trim();

  const quotedParticipant = String(
    payload?.replyTo?.participantPn ||
      payload?.replyTo?.participant ||
      payload?._data?.quotedParticipant ||
      ctxInfo?.participantPn ||
      ctxInfo?.ParticipantPn ||
      ctxInfo?.participant ||
      ctxInfo?.Participant ||
      ''
  ).trim();

  const quotedFromMe = Boolean(
    payload?.replyTo?.fromMe === true ||
      payload?._data?.quotedMsg?.fromMe === true ||
      (quotedWahaId && quotedWahaId.startsWith('true_'))
  );

  return {
    quotedWahaId,
    quotedRawBody,
    quotedParticipant,
    quotedPushName,
    quotedFromMe,
  };
}

export interface WahaEditInfo {
  targetMessageId: string;
  newBody: string;
}

function extractTextFromEditedMessageNode(node: any): string {
  if (!node || typeof node !== 'object') return '';
  const unwrapped = unwrapWahaProtoMessage(node);
  const candidate =
    unwrapped?.conversation ||
    unwrapped?.Conversation ||
    unwrapped?.extendedTextMessage?.text ||
    unwrapped?.ExtendedTextMessage?.Text ||
    unwrapped?.imageMessage?.caption ||
    unwrapped?.ImageMessage?.Caption ||
    unwrapped?.videoMessage?.caption ||
    unwrapped?.VideoMessage?.Caption ||
    unwrapped?.documentMessage?.caption ||
    unwrapped?.DocumentMessage?.Caption ||
    unwrapped?.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    unwrapped?.DocumentWithCaptionMessage?.Message?.DocumentMessage?.Caption ||
    '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

export function extractWahaEditInfo(payload: any, isEditedEvent = false): WahaEditInfo | null {
  if (!payload || typeof payload !== 'object') return null;

  const roots = [
    payload?._data?.message,
    payload?._data?.Message,
    payload?._data?.Info?.Message,
    payload?.message,
    payload?.after?._data?.Message,
    payload?.after?._data?.message,
    payload?.after?.message,
    payload?._data,
    payload,
  ];

  for (const root of roots) {
    let cur = root;
    for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth++) {
      const editedWrap = cur.editedMessage || cur.EditedMessage;
      const proto =
        editedWrap?.message?.protocolMessage ||
        editedWrap?.Message?.ProtocolMessage ||
        cur.protocolMessage ||
        cur.ProtocolMessage;

      if (proto && typeof proto === 'object') {
        const pType = proto.type ?? proto.Type;
        const innerEdited = proto.editedMessage || proto.EditedMessage;
        const isEditProto =
          pType === 14 ||
          String(pType || '').toUpperCase() === 'MESSAGE_EDIT' ||
          Boolean(innerEdited && typeof innerEdited === 'object');

        if (isEditProto) {
          const targetId = String(
            proto.key?.id ||
              proto.key?.ID ||
              proto.Key?.ID ||
              proto.Key?.id ||
              payload?.editedMessageId ||
              payload?._data?.protocolMessageKey?.id ||
              payload?._data?.protocolMessageKey?._serialized ||
              payload?.before?.id ||
              ''
          ).trim();
          const newBody =
            extractTextFromEditedMessageNode(innerEdited) ||
            String(payload?.body || payload?.text || payload?.after?.body || '').trim();
          if (targetId && newBody) {
            return { targetMessageId: targetId, newBody };
          }
        }
      }

      cur =
        cur.deviceSentMessage?.message ||
        cur.deviceSentMessage?.Message ||
        cur.DeviceSentMessage?.message ||
        cur.DeviceSentMessage?.Message ||
        cur.ephemeralMessage?.message ||
        cur.ephemeralMessage?.Message ||
        cur.EphemeralMessage?.message ||
        cur.EphemeralMessage?.Message ||
        cur.viewOnceMessage?.message ||
        cur.viewOnceMessage?.Message ||
        cur.viewOnceMessageV2?.message ||
        cur.viewOnceMessageV2?.Message ||
        null;
    }
  }

  if (isEditedEvent) {
    const rawId =
      payload?.editedMessageId ||
      payload?.messageId ||
      payload?.before?.id ||
      payload?.after?.id ||
      (typeof payload?.id === 'string' ? payload.id : payload?.id?._serialized || payload?.id?.id) ||
      payload?._data?.protocolMessageKey?.id ||
      payload?._data?.key?.id ||
      payload?._data?.Info?.ID ||
      '';
    const targetId = String(rawId || '').trim();
    const newBody = String(
      payload?.body ||
        payload?.text ||
        payload?.after?.body ||
        payload?.after?.text ||
        payload?._data?.body ||
        ''
    ).trim();
    if (targetId && newBody) {
      return { targetMessageId: targetId, newBody };
    }
  }

  return null;
}

export function extractWahaForwardingMeta(payload: any): {
  forwarded: boolean;
  forwardingScore: number;
  forwardedFromChannel?: string;
} | null {
  const ctxInfo = extractWahaContextInfo(payload);
  const rawScore = Number(
    ctxInfo?.forwardingScore ??
      ctxInfo?.ForwardingScore ??
      payload?.forwardingScore ??
      payload?._data?.forwardingScore ??
      payload?._data?.Info?.ForwardingScore ??
      0
  );
  const score = Number.isFinite(rawScore) && rawScore > 0 ? Math.floor(rawScore) : 0;
  const newsletterInfo =
    ctxInfo?.forwardedNewsletterMessageInfo ||
    ctxInfo?.ForwardedNewsletterMessageInfo ||
    payload?._data?.forwardedNewsletterMessageInfo ||
    payload?._data?.ForwardedNewsletterMessageInfo ||
    null;
  const newsletterName = String(
    newsletterInfo?.newsletterName ||
      newsletterInfo?.NewsletterName ||
      newsletterInfo?.name ||
      newsletterInfo?.Name ||
      ''
  ).trim();
  const isForwarded = Boolean(
    ctxInfo?.isForwarded === true ||
      ctxInfo?.IsForwarded === true ||
      payload?.isForwarded === true ||
      payload?._data?.isForwarded === true ||
      payload?._data?.Info?.IsForwarded === true ||
      score > 0 ||
      newsletterInfo
  );
  if (!isForwarded) return null;
  return {
    forwarded: true,
    forwardingScore: score > 0 ? score : 1,
    ...(newsletterName ? { forwardedFromChannel: newsletterName } : {}),
  };
}

export function isGenericDisplayName(name?: string | null): boolean {
  if (!name) return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (
    /^(pelanggan|anggota grup|tim cs|whatsapp langsung|whatsapp user|kontak baru|peserta|pesan sebelumnya|tanpa nama|unknown)$/i.test(
      trimmed
    )
  ) {
    return true;
  }
  if (/^kontak\s+\+?\d{3,16}$/i.test(trimmed)) return true;
  if (/@(lid|c\.us|s\.whatsapp\.net|g\.us)$/i.test(trimmed)) return true;
  if (/^\+?\d{6,16}$/.test(trimmed.replace(/[\s-]/g, ''))) return true;
  return false;
}

// Bind a WhatsApp group JID to exactly one CRM contact even when several sessions receive the same group message at once
async function claimGroupIdentity(params: {
  companyId: string;
  groupJid: string;
  contact: typeof contacts.$inferSelect;
  name: string;
  now: Date;
}): Promise<typeof contacts.$inferSelect> {
  const { companyId, groupJid, contact, name, now } = params;
  await db
    .insert(contactIdentities)
    .values({
      id: crypto.randomUUID(),
      companyId,
      contactId: contact.id,
      channel: 'WHATSAPP',
      externalId: groupJid,
      handle: name,
      createdAt: now,
    })
    .onConflictDoNothing()
    .catch(() => {});

  const owner = await db
    .select()
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.companyId, companyId),
        eq(contactIdentities.channel, 'WHATSAPP'),
        eq(contactIdentities.externalId, groupJid)
      )
    )
    .limit(1);
  if (!owner[0] || owner[0].contactId === contact.id) return contact;

  const winner = await db
    .select()
    .from(contacts)
    .where(and(eq(contacts.id, owner[0].contactId), eq(contacts.companyId, companyId)))
    .limit(1);
  if (!winner[0]) return contact;
  await db
    .delete(contacts)
    .where(and(eq(contacts.id, contact.id), eq(contacts.companyId, companyId)))
    .catch(() => {});
  return winner[0];
}

export function pickSessionScopedMessage<T extends { wahaSession?: string | null }>(
  rows: T[],
  session?: string | null
): T | undefined {
  if (!rows.length) return undefined;
  const clean = String(session || '').trim().toLowerCase();
  if (clean) {
    const match = rows.find((r) => String(r.wahaSession || '').trim().toLowerCase() === clean);
    if (match) return match;
  }
  return rows[0];
}

export function pickBestContactDisplayName(
  contactName?: string | null,
  pushName?: string | null,
  fallbackPhone?: string | null
): string | null {
  const cleanContact = contactName?.trim() || '';
  const cleanPush = pushName?.trim() || '';
  if (cleanContact && !isGenericDisplayName(cleanContact)) return cleanContact;
  if (cleanPush && !isGenericDisplayName(cleanPush)) return cleanPush;
  if (cleanContact) return cleanContact;
  if (cleanPush) return cleanPush;
  const norm = normalizePhoneNumber(fallbackPhone || '');
  return norm ? `+${norm}` : null;
}

export interface InboundWahaRichData {
  messageType: 'TEXT' | 'MEDIA' | 'LOCATION' | 'CONTACT' | 'POLL' | 'BUTTONS';
  body: string;
  metadata: Record<string, any> | null;
  reaction?: {
    targetMessageId: string;
    emoji: string;
  } | null;
  revokedTargetId?: string | null;
  editedTarget?: WahaEditInfo | null;
}

export function extractInboundWahaRichData(
  payload: any,
  mediaMeta: InboundWahaMediaMeta,
  fallbackText?: string
): InboundWahaRichData {
  const base = extractBaseInboundWahaRichData(payload, mediaMeta, fallbackText);
  if (!base.reaction && !base.revokedTargetId && !base.editedTarget) {
    const fwdMeta = extractWahaForwardingMeta(payload);
    if (fwdMeta) {
      base.metadata = { ...(base.metadata || {}), ...fwdMeta };
    }
  }
  return base;
}

function extractBaseInboundWahaRichData(
  payload: any,
  mediaMeta: InboundWahaMediaMeta,
  fallbackText?: string
): InboundWahaRichData {
  const msg = extractWahaProtoMessage(payload);

  // 1. Reaction (inline reactionMessage OR message.reaction payload)
  const reactionPayload = payload?.reaction || msg?.reactionMessage;
  if (reactionPayload && typeof reactionPayload === 'object') {
    const targetMessageId = String(
      reactionPayload?.messageId ||
        reactionPayload?.key?.id ||
        reactionPayload?.key?.ID ||
        payload?._data?.reaction?.key?.id ||
        ''
    ).trim();
    if (targetMessageId) {
      return {
        messageType: 'TEXT',
        body: '',
        metadata: null,
        reaction: {
          targetMessageId,
          emoji: String(reactionPayload?.text ?? reactionPayload?.emoji ?? '').trim(),
        },
      };
    }
  }

  // 2a. Edited message (protocolMessage type 14 / MESSAGE_EDIT across NOWEB, GOWS, WEBJS)
  const editedTarget = extractWahaEditInfo(payload, false);
  if (editedTarget) {
    return {
      messageType: 'TEXT',
      body: editedTarget.newBody,
      metadata: null,
      editedTarget,
    };
  }

  // 2. Revoked / Deleted for everyone by sender (protocolMessage type 0 / REVOKE across NOWEB, GOWS, WEBJS)
  const protoMsg =
    msg?.protocolMessage ||
    payload?.protocolMessage ||
    payload?._data?.protocolMessage ||
    payload?.after?._data?.Message?.protocolMessage ||
    payload?.after?._data?.message?.protocolMessage;
  const protoType = protoMsg?.type ?? protoMsg?.Type;
  const protoTargetId =
    protoMsg?.key?.id ||
    protoMsg?.key?.ID ||
    protoMsg?.Key?.ID ||
    protoMsg?.Key?.id ||
    payload?.revokedMessageId ||
    payload?._data?.protocolMessageKey?.id ||
    payload?._data?.protocolMessageKey?._serialized ||
    payload?.before?.id ||
    null;
  if (
    (protoMsg &&
      (protoType === 0 || String(protoType).toUpperCase() === 'REVOKE') &&
      protoTargetId) ||
    ((payload?.type === 'revoked' ||
      payload?._data?.subtype === 'revoke' ||
      payload?._data?.Info?.Type === 'revoked') &&
      protoTargetId)
  ) {
    return {
      messageType: 'TEXT',
      body: '',
      metadata: null,
      revokedTargetId: String(protoTargetId).trim(),
    };
  }

  // 3. Location / Live Location
  const rawLoc = payload?.location || msg?.locationMessage || msg?.liveLocationMessage;
  if (rawLoc && typeof rawLoc === 'object') {
    const lat = Number(rawLoc.latitude ?? rawLoc.degreesLatitude ?? rawLoc.lat);
    const lng = Number(rawLoc.longitude ?? rawLoc.degreesLongitude ?? rawLoc.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      const isLive = Boolean(msg?.liveLocationMessage || rawLoc.live || payload?.type === 'live_location');
      const name =
        String(rawLoc.name || rawLoc.description || rawLoc.comment || rawLoc.caption || '').trim() ||
        undefined;
      const address = String(rawLoc.address || '').trim() || undefined;
      const url =
        String(rawLoc.url || '').trim() || `https://www.google.com/maps?q=${lat},${lng}`;
      const accuracyRaw = Number(rawLoc.accuracyInMeters);
      const locationData: WahaLocationData = {
        latitude: lat,
        longitude: lng,
        ...(name ? { name } : {}),
        ...(address ? { address } : {}),
        url,
        ...(isLive ? { isLive: true } : {}),
        ...(Number.isFinite(accuracyRaw) && accuracyRaw > 0 ? { accuracyInMeters: accuracyRaw } : {}),
      };
      const label = [name, address].filter(Boolean).join(' — ');
      const bodyText = isLive
        ? `[Live Lokasi]${label ? ` ${label}` : ''}`
        : label
        ? `[Lokasi] ${label}`
        : `[Lokasi dibagikan] ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      return {
        messageType: 'LOCATION',
        body: bodyText,
        metadata: {
          kind: 'LOCATION',
          location: locationData,
        },
      };
    }
  }

  // 4. Shared Contacts (vCard / contactMessage / contactsArrayMessage)
  const vCardInputs: Array<{ vcard: string; displayName?: string }> = [];
  if (Array.isArray(payload?.vCards)) {
    for (const v of payload.vCards) {
      if (typeof v === 'string' && v.trim()) vCardInputs.push({ vcard: v });
      else if (v && typeof v === 'object' && typeof v.vcard === 'string') {
        vCardInputs.push({ vcard: v.vcard, displayName: v.displayName });
      }
    }
  }
  if (Array.isArray(payload?._data?.vCards)) {
    for (const v of payload._data.vCards) {
      if (typeof v === 'string' && v.trim()) vCardInputs.push({ vcard: v });
    }
  }
  if (msg?.contactMessage?.vcard) {
    vCardInputs.push({
      vcard: String(msg.contactMessage.vcard),
      displayName: msg.contactMessage.displayName,
    });
  }
  if (Array.isArray(msg?.contactsArrayMessage?.contacts)) {
    for (const c of msg.contactsArrayMessage.contacts) {
      if (c?.vcard) {
        vCardInputs.push({ vcard: String(c.vcard), displayName: c.displayName });
      }
    }
  }
  if (Array.isArray(payload?.contacts)) {
    for (const c of payload.contacts) {
      if (typeof c === 'string' && c.includes('BEGIN:VCARD')) {
        vCardInputs.push({ vcard: c });
      } else if (c && typeof c === 'object' && c.vcard) {
        vCardInputs.push({ vcard: String(c.vcard), displayName: c.displayName || c.fullName });
      }
    }
  }

  if (vCardInputs.length > 0) {
    const parsedContacts: WahaSharedContactItem[] = [];
    const seen = new Set<string>();
    for (const entry of vCardInputs) {
      const parsed = parseVCardString(entry.vcard, entry.displayName);
      if (!parsed) continue;
      const key = `${parsed.fullName}|${parsed.phones.join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      parsedContacts.push(parsed);
    }
    if (parsedContacts.length > 0) {
      const first = parsedContacts[0];
      const firstPhone = first.phones[0] ? ` (+${first.phones[0].replace(/^\+/, '')})` : '';
      const extraCount = parsedContacts.length > 1 ? ` +${parsedContacts.length - 1} kontak lainnya` : '';
      return {
        messageType: 'CONTACT',
        body: `[Kontak] ${first.fullName}${firstPhone}${extraCount}`,
        metadata: {
          kind: 'CONTACT',
          sharedContacts: parsedContacts,
        },
      };
    }
  }

  // 5. Stickers (clear dedicated metadata + clean sticker flag)
  if (mediaMeta.isSticker) {
    const isAnimated = Boolean(msg?.stickerMessage?.isAnimated);
    return {
      messageType: 'MEDIA',
      body: '[Stiker]',
      metadata: {
        kind: 'STICKER',
        sticker: { isAnimated },
      },
    };
  }

  // 6. Polls (pollCreationMessage / V2 / V3)
  const pollMsg =
    msg?.pollCreationMessageV3 ||
    msg?.pollCreationMessageV2 ||
    msg?.pollCreationMessage ||
    payload?.poll;
  if (pollMsg && (pollMsg.name || pollMsg.question)) {
    const question = String(pollMsg.name || pollMsg.question).trim();
    const rawOpts = Array.isArray(pollMsg.options) ? pollMsg.options : [];
    const options = rawOpts
      .map((o: any) => (typeof o === 'string' ? o : String(o?.optionName || o?.name || '').trim()))
      .filter(Boolean);
    const selectableCount = Number(pollMsg.selectableOptionsCount ?? pollMsg.selectableCount);
    const multipleAnswers = Number.isFinite(selectableCount) ? selectableCount !== 1 : Boolean(pollMsg.multipleAnswers);
    if (question) {
      const summaryLines = [`[Polling] ${question}`, ...options.map((o: string, i: number) => `${i + 1}. ${o}`)];
      return {
        messageType: 'POLL',
        body: summaryLines.join('\n'),
        metadata: {
          kind: 'POLL',
          poll: {
            question,
            options,
            multipleAnswers,
          },
        },
      };
    }
  }

  // 7. Catalog Product / Order / Group Invite / Call log
  if (msg?.orderMessage && typeof msg.orderMessage === 'object') {
    const om = msg.orderMessage;
    const itemCount = Number(om.itemCount || 0);
    const orderTitle = String(om.orderTitle || om.message || 'Pesanan WhatsApp').trim();
    const totalAmount = om.totalAmount1000 ? Math.round(Number(om.totalAmount1000) / 1000) : undefined;
    const currency = String(om.totalCurrencyCode || 'IDR').trim();
    return {
      messageType: 'TEXT',
      body: `[Pesanan] ${orderTitle}${itemCount > 0 ? ` (${itemCount} item)` : ''}`,
      metadata: {
        kind: 'ORDER',
        order: {
          orderId: om.orderId || undefined,
          title: orderTitle,
          itemCount: itemCount || undefined,
          totalAmount,
          currency,
        },
      },
    };
  }

  if (msg?.productMessage?.product && typeof msg.productMessage.product === 'object') {
    const prod = msg.productMessage.product;
    const title = String(prod.title || 'Produk Katalog').trim();
    const desc = String(prod.description || '').trim() || undefined;
    const price = prod.priceAmount1000 ? Math.round(Number(prod.priceAmount1000) / 1000) : undefined;
    const currency = String(prod.currencyCode || 'IDR').trim();
    return {
      messageType: 'TEXT',
      body: `[Produk Katalog] ${title}`,
      metadata: {
        kind: 'PRODUCT',
        product: {
          productId: prod.productId || undefined,
          title,
          description: desc,
          price,
          currency,
        },
      },
    };
  }

  if (msg?.groupInviteMessage && typeof msg.groupInviteMessage === 'object') {
    const gi = msg.groupInviteMessage;
    const groupName = String(gi.groupName || 'Grup WhatsApp').trim();
    const caption = String(gi.caption || '').trim() || undefined;
    return {
      messageType: 'TEXT',
      body: `[Undangan Grup] ${groupName}${caption ? ` — ${caption}` : ''}`,
      metadata: {
        kind: 'GROUP_INVITE',
        groupInvite: {
          groupJid: gi.groupJid || undefined,
          groupName,
          inviteCode: gi.inviteCode || undefined,
          caption,
        },
      },
    };
  }

  if (mediaMeta.hasMedia || mediaMeta.mediaType) {
    return {
      messageType: 'MEDIA',
      body: fallbackText || '',
      metadata: null,
    };
  }

  return {
    messageType: 'TEXT',
    body: fallbackText || '',
    metadata: null,
  };
}

export function extractInboundWahaMentions(payload: any, ctxInfo?: Record<string, any> | null): {
  mentions: string[];
  mentionHints: Record<string, string>;
} {
  const effectiveCtx = ctxInfo ?? extractWahaContextInfo(payload);
  const unwrapped = extractWahaProtoMessage(payload);
  const rawEntries: any[] = [
    ...(Array.isArray(payload?.mentions) ? payload.mentions : []),
    ...(Array.isArray(payload?._data?.mentionedJidList) ? payload._data.mentionedJidList : []),
    ...(Array.isArray(payload?._data?.Info?.MentionedJID) ? payload._data.Info.MentionedJID : []),
    ...(Array.isArray(effectiveCtx?.mentionedJid) ? effectiveCtx.mentionedJid : []),
    ...(Array.isArray(effectiveCtx?.MentionedJID) ? effectiveCtx.MentionedJID : []),
    ...(Array.isArray(effectiveCtx?.groupMentions) ? effectiveCtx.groupMentions : []),
    ...(Array.isArray(effectiveCtx?.GroupMentions) ? effectiveCtx.GroupMentions : []),
    ...(Array.isArray(unwrapped?.extendedTextMessage?.contextInfo?.mentionedJid)
      ? unwrapped.extendedTextMessage.contextInfo.mentionedJid
      : []),
    ...(Array.isArray(unwrapped?.ExtendedTextMessage?.ContextInfo?.MentionedJID)
      ? unwrapped.ExtendedTextMessage.ContextInfo.MentionedJID
      : []),
    ...(Array.isArray(payload?._data?.message?.extendedTextMessage?.contextInfo?.mentionedJid)
      ? payload._data.message.extendedTextMessage.contextInfo.mentionedJid
      : []),
    ...(Array.isArray(payload?._data?.Message?.extendedTextMessage?.contextInfo?.mentionedJid)
      ? payload._data.Message.extendedTextMessage.contextInfo.mentionedJid
      : []),
    ...(Array.isArray(payload?._data?.Message?.ExtendedTextMessage?.ContextInfo?.MentionedJID)
      ? payload._data.Message.ExtendedTextMessage.ContextInfo.MentionedJID
      : []),
  ];

  const mentionsSet = new Set<string>();
  const mentionHints: Record<string, string> = {};

  for (const item of rawEntries) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean) mentionsSet.add(clean);
      continue;
    }
    if (item && typeof item === 'object') {
      const jid = String(
        item._serialized || item.id || item.jid || item.groupJid || item.GroupJID || ''
      ).trim();
      if (jid) {
        mentionsSet.add(jid);
        const hint = String(
          item.name ||
            item.pushname ||
            item.pushName ||
            item.notifyName ||
            item.groupSubject ||
            item.GroupSubject ||
            item.subject ||
            ''
        ).trim();
        if (hint && !isGenericDisplayName(hint)) {
          mentionHints[jid] = hint;
          const digits = jid.replace(/@.*$/, '').replace(/\D/g, '');
          if (digits) mentionHints[digits] = hint;
        }
      }
    }
  }

  return {
    mentions: Array.from(mentionsSet),
    mentionHints,
  };
}

export function extractInboundWahaText(payload: any): string {
  const msg = extractWahaProtoMessage(payload);
  const docWithCaptionMsg =
    msg?.documentWithCaptionMessage?.message?.documentMessage ||
    msg?.DocumentWithCaptionMessage?.Message?.DocumentMessage;
  const candidates = [
    payload?.body,
    payload?.caption,
    payload?._data?.body,
    payload?._data?.caption,
    msg?.conversation,
    msg?.Conversation,
    msg?.extendedTextMessage?.text,
    msg?.ExtendedTextMessage?.Text,
    msg?.imageMessage?.caption,
    msg?.ImageMessage?.Caption,
    msg?.videoMessage?.caption,
    msg?.VideoMessage?.Caption,
    msg?.documentMessage?.caption,
    msg?.DocumentMessage?.Caption,
    docWithCaptionMsg?.caption,
    docWithCaptionMsg?.Caption,
    msg?.buttonsResponseMessage?.selectedDisplayText,
    msg?.ButtonsResponseMessage?.SelectedDisplayText,
    msg?.listResponseMessage?.title,
    msg?.ListResponseMessage?.Title,
    msg?.templateButtonReplyMessage?.selectedDisplayText,
    msg?.TemplateButtonReplyMessage?.SelectedDisplayText,
    msg?.interactiveResponseMessage?.body?.text,
    msg?.InteractiveResponseMessage?.Body?.Text,
    msg?.pollUpdateMessage || msg?.PollUpdateMessage ? '[Suara polling diterima]' : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  if (payload?.location || msg?.locationMessage) {
    return '[Lokasi dibagikan]';
  }
  if (payload?.vCards || msg?.contactMessage || msg?.contactsArrayMessage) {
    return '[Kontak dibagikan]';
  }
  if (msg?.stickerMessage || payload?.type === 'sticker') {
    return '[Stiker]';
  }
  return '';
}

export interface InboundWahaMediaMeta {
  hasMedia: boolean;
  rawMediaUrl: string | null;
  inlineBase64: string | null;
  mimetype: string | null;
  mediaType: 'image' | 'video' | 'audio' | 'document' | null;
  mediaName: string | null;
  isSticker: boolean;
}

export function extractInboundWahaMediaMeta(payload: any): InboundWahaMediaMeta {
  const msg = extractWahaProtoMessage(payload);
  const docMsg =
    msg?.documentWithCaptionMessage?.message?.documentMessage ||
    msg?.DocumentWithCaptionMessage?.Message?.DocumentMessage ||
    msg?.DocumentWithCaptionMessage?.message?.documentMessage ||
    msg?.documentMessage ||
    msg?.DocumentMessage;
  const imgMsg = msg?.imageMessage || msg?.ImageMessage;
  const vidMsg = msg?.videoMessage || msg?.VideoMessage;
  const audMsg = msg?.audioMessage || msg?.AudioMessage;
  const stickerMsg = msg?.stickerMessage || msg?.StickerMessage;

  const rawMediaUrl =
    String(payload?.media?.url || payload?.mediaUrl || payload?._data?.mediaUrl || '').trim() ||
    null;
  const inlineBase64 =
    String(payload?.media?.data || payload?.media?.base64 || payload?._data?.mediaData || '').trim() ||
    null;

  const rawType = String(payload?.type || '').toLowerCase().trim();
  const isSticker = Boolean(stickerMsg || rawType === 'sticker');

  const rawMime = String(
    payload?.media?.mimetype ||
      payload?._data?.mimetype ||
      imgMsg?.mimetype ||
      imgMsg?.Mimetype ||
      vidMsg?.mimetype ||
      vidMsg?.Mimetype ||
      audMsg?.mimetype ||
      audMsg?.Mimetype ||
      docMsg?.mimetype ||
      docMsg?.Mimetype ||
      stickerMsg?.mimetype ||
      stickerMsg?.Mimetype ||
      ''
  )
    .split(';')[0]
    .trim()
    .toLowerCase();

  let mediaType: 'image' | 'video' | 'audio' | 'document' | null = null;
  if (docMsg || rawType === 'document') {
    mediaType = 'document';
  } else if (rawMime.startsWith('image/') || isSticker || imgMsg || rawType === 'image') {
    mediaType = 'image';
  } else if (rawMime.startsWith('video/') || vidMsg || rawType === 'video') {
    mediaType = 'video';
  } else if (rawMime.startsWith('audio/') || audMsg || rawType === 'audio' || rawType === 'ptt') {
    mediaType = 'audio';
  } else if (payload?.hasMedia || rawMediaUrl || inlineBase64) {
    mediaType = 'document';
  }

  const effectiveMime =
    rawMime ||
    (isSticker
      ? 'image/webp'
      : mediaType === 'image'
      ? 'image/jpeg'
      : mediaType === 'video'
      ? 'video/mp4'
      : mediaType === 'audio'
      ? 'audio/ogg'
      : null);

  const rawName =
    String(
      payload?.media?.filename ||
        payload?._data?.filename ||
        docMsg?.fileName ||
        docMsg?.FileName ||
        docMsg?.title ||
        docMsg?.Title ||
        payload?._data?.Info?.FileName ||
        ''
    ).trim() || null;

  const hasMedia = Boolean(
    payload?.hasMedia || rawMediaUrl || inlineBase64 || imgMsg || vidMsg || audMsg || docMsg || stickerMsg
  );

  return {
    hasMedia,
    rawMediaUrl,
    inlineBase64,
    mimetype: effectiveMime,
    mediaType: hasMedia ? mediaType : null,
    mediaName: rawName,
    isSticker,
  };
}

export function extractPhoneCandidatesFromWahaPayload(payload: any, isFromMe?: boolean): string[] {
  const fromMeFlag = isFromMe !== undefined ? isFromMe : isWahaFromMe(payload);
  const deviceDest = fromMeFlag ? extractDeviceSentDestinationJid(payload) : '';
  const raw = fromMeFlag
    ? [
        deviceDest,
        payload?._data?.key?.remoteJid,
        payload?.chatId,
        payload?.to,
        payload?._data?.Info?.Chat,
        payload?._data?.key?.remoteJidAlt,
        payload?._data?.Info?.RecipientAlt,
      ]
    : [
        payload?.to,
        payload?.from,
        payload?.chatId,
        payload?._data?.Info?.SenderAlt,
        payload?._data?.Info?.Chat,
        payload?._data?.Info?.RecipientAlt,
        payload?._data?.key?.remoteJidAlt,
        payload?._data?.key?.remoteJid,
        payload?._data?.key?.senderPn,
        payload?._data?.key?.participantPn,
        payload?.participant,
      ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || !isPhoneWahaJid(trimmed)) continue;
    const normalized = normalizePhoneNumber(fromWahaChatId(trimmed));
    const digits = normalized.replace(/\D/g, '');
    if (digits.length >= 7 && digits.length <= 15 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function extractGroupParticipant(payload: any): {
  participantJid: string | null;
  participantPhone: string | null;
} {
  const jidCandidates = [
    payload?.participant,
    payload?.author,
    payload?._data?.participant,
    payload?._data?.key?.participant,
    payload?._data?.Info?.SenderAlt,
    payload?._data?.Info?.Sender,
  ];
  let participantJid: string | null = null;
  for (const c of jidCandidates) {
    if (typeof c !== 'string') continue;
    const trimmed = c.trim();
    if (!trimmed || trimmed.toLowerCase().endsWith('@g.us') || trimmed.toLowerCase().endsWith('@broadcast')) {
      continue;
    }
    participantJid = trimmed;
    break;
  }

  const phoneCandidates = [
    payload?._data?.Info?.SenderAlt,
    payload?._data?.key?.participantPn,
    payload?._data?.key?.senderPn,
    participantJid,
  ];
  let participantPhone: string | null = null;
  for (const c of phoneCandidates) {
    if (typeof c !== 'string') continue;
    const trimmed = c.trim();
    if (!trimmed || !isPhoneWahaJid(trimmed)) continue;
    const normalized = normalizePhoneNumber(fromWahaChatId(trimmed));
    const digits = normalized.replace(/\D/g, '');
    if (digits.length >= 7 && digits.length <= 15) {
      participantPhone = normalized;
      break;
    }
  }

  return { participantJid, participantPhone };
}

export function extractWahaPresenceDetail(
  payload: any
): {
  chatId: string;
  isGroup: boolean;
  participantJid: string | null;
  status: 'typing' | 'recording' | 'online' | 'paused';
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const presenceList = Array.isArray(payload.presences) ? payload.presences : [];
  const firstEntry =
    presenceList.find((p: any) => {
      const st = String(
        p?.lastKnownPresence || p?.presence || p?.state || p?.State || ''
      )
        .toLowerCase()
        .trim();
      return st === 'composing' || st === 'typing' || st === 'recording' || st === 'available' || st === 'online';
    }) ||
    presenceList[0] ||
    null;
  const chatId = String(
    payload.id ||
      payload.chatId ||
      payload.from ||
      payload._data?.Chat ||
      payload._data?.From ||
      firstEntry?.id ||
      ''
  ).trim();
  const isGroup = chatId.toLowerCase().endsWith('@g.us');
  if (!chatId || (!isPersonalWahaJid(chatId) && !isGroup)) return null;

  const participantJid =
    String(
      firstEntry?.participant ||
        firstEntry?.Participant ||
        payload.participant ||
        payload._data?.Participant ||
        (!isGroup ? chatId : '')
    ).trim() || null;

  const rawMedia = String(
    firstEntry?.media || firstEntry?.Media || payload.media || payload.Media || payload._data?.Media || ''
  )
    .toLowerCase()
    .trim();
  const rawPresence = String(
    firstEntry?.lastKnownPresence ||
      firstEntry?.presence ||
      firstEntry?.state ||
      firstEntry?.State ||
      payload.lastKnownPresence ||
      payload.presence ||
      payload.state ||
      payload.State ||
      payload._data?.State ||
      ''
  )
    .toLowerCase()
    .trim();

  if (rawPresence === 'composing' || rawPresence === 'typing') {
    return {
      chatId,
      isGroup,
      participantJid,
      status: rawMedia === 'audio' ? 'recording' : 'typing',
    };
  }
  if (rawPresence === 'recording') {
    return { chatId, isGroup, participantJid, status: 'recording' };
  }
  if (rawPresence === 'available' || rawPresence === 'online') {
    return { chatId, isGroup, participantJid, status: 'online' };
  }
  if (rawPresence === 'paused' || rawPresence === 'unavailable' || rawPresence === 'offline') {
    return { chatId, isGroup, participantJid, status: 'paused' };
  }
  return null;
}

export function extractWahaPresence(
  payload: any
): { chatId: string; status: 'typing' | 'recording' | 'online' | 'paused' } | null {
  const detail = extractWahaPresenceDetail(payload);
  if (!detail || detail.isGroup) return null;
  return { chatId: detail.chatId, status: detail.status };
}

export function extractWahaMessageIds(payload: any): { exactIds: string[]; stanzaIds: string[] } {
  const batchIds = [
    ...(Array.isArray(payload?.ids) ? payload.ids : []),
    ...(Array.isArray(payload?.messageIds) ? payload.messageIds : []),
    ...(Array.isArray(payload?._data?.Info?.IDs) ? payload._data.Info.IDs : []),
    ...(Array.isArray(payload?._data?.Info?.MessageIDs) ? payload._data.Info.MessageIDs : []),
    ...(Array.isArray(payload?._data?.MessageIDs) ? payload._data.MessageIDs : []),
    ...(Array.isArray(payload?._data?.Receipt?.MessageIDs) ? payload._data.Receipt.MessageIDs : []),
  ];
  const rawCandidates = [
    payload?.id?._serialized,
    typeof payload?.id === 'string' ? payload.id : null,
    payload?.id?.id,
    payload?._data?.id?._serialized,
    payload?._data?.id?.id,
    payload?._data?.Info?.ID,
    payload?._data?.key?.id,
    ...batchIds,
  ];
  const exactSet = new Set<string>();
  const stanzaSet = new Set<string>();

  for (const val of rawCandidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    exactSet.add(trimmed);
    // WAHA serialized IDs follow `<fromMe>_<chatJid>_<STANZA>[_<participantJid>]`
    // (e.g. `true_120363...@g.us_3EB0ABC..._628123...@c.us` or `true_status@broadcast_<STANZA>_<VIEWER_JID>`)
    const jidScopedMatch = trimmed.match(/@(?:g\.us|c\.us|s\.whatsapp\.net|lid|broadcast)_([^_@]+)(?:_|$)/i);
    if (jidScopedMatch?.[1] && jidScopedMatch[1].length >= 6) {
      stanzaSet.add(jidScopedMatch[1].trim());
    }
    const lastUnderscore = trimmed.lastIndexOf('_');
    if (lastUnderscore !== -1 && lastUnderscore < trimmed.length - 1) {
      const stanza = trimmed.slice(lastUnderscore + 1).trim();
      if (stanza.length >= 8 && !stanza.includes('@')) {
        stanzaSet.add(stanza);
      }
    } else if (trimmed.length >= 8 && !trimmed.includes('@') && !/\s/.test(trimmed)) {
      stanzaSet.add(trimmed);
    }
  }

  return {
    exactIds: Array.from(exactSet),
    stanzaIds: Array.from(stanzaSet),
  };
}

export function buildWahaInboundLockKey(
  companyId: string,
  session: string | null | undefined,
  payload: any,
  fallbackFrom: string
): string {
  const { exactIds, stanzaIds } = extractWahaMessageIds(payload);
  const lockToken = stanzaIds[0] || exactIds[0] || null;
  const sessionKey = (session || '').trim().toLowerCase();
  return lockToken
    ? `msg:${companyId}:${sessionKey}:${lockToken}`
    : `chat:${companyId}:${sessionKey}:${String(fallbackFrom || '').trim().toLowerCase()}`;
}

function extractWahaInboundSenderSnapshot(
  payload: any,
  rawFrom: string,
  isGroupChat: boolean,
  isFromMe: boolean
): { senderName: string | null; senderPhone: string | null; senderJid: string | null } {
  const senderName =
    String(
      payload?.notifyName ||
        payload?._data?.notifyName ||
        payload?._data?.Info?.PushName ||
        payload?._data?.pushName ||
        ''
    ).trim() || null;
  const senderJid =
    String(
      payload?.participant ||
        payload?._data?.participant ||
        payload?._data?.Info?.SenderAlt ||
        payload?._data?.Info?.Sender ||
        (!isGroupChat ? rawFrom : '') ||
        ''
    ).trim() || null;
  const candidateDigits =
    senderJid && isPhoneWahaJid(senderJid)
      ? normalizePhoneNumber(fromWahaChatId(senderJid))
      : !isGroupChat && isPhoneWahaJid(rawFrom)
      ? normalizePhoneNumber(fromWahaChatId(rawFrom))
      : extractPhoneCandidatesFromWahaPayload(payload, isFromMe)[0] || null;
  return {
    senderName,
    senderPhone: candidateDigits || null,
    senderJid,
  };
}

export function extractStatusAckParticipant(payload: any, exactIds: string[]): string | null {
  const directCandidates = [
    payload?.participant,
    payload?.id?.participant,
    payload?._data?.Info?.SenderAlt,
    payload?._data?.Info?.Sender,
    payload?._data?.participant,
    payload?._data?.key?.participant,
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && !trimmed.toLowerCase().startsWith('status@broadcast')) {
        return trimmed;
      }
    }
  }
  for (const idStr of exactIds) {
    const suffixMatch = idStr.match(/status@broadcast_[^_]+_(.+)$/i);
    if (suffixMatch?.[1]) {
      const viewer = suffixMatch[1].trim();
      if (viewer && !viewer.toLowerCase().startsWith('status@broadcast')) {
        return viewer;
      }
    }
  }
  return null;
}

export interface GroupMessageReceiptEntry {
  jid: string;
  phone?: string | null;
  name?: string | null;
  ackStatus: number; // 2 = DELIVERED, 3 = READ, 4 = PLAYED
  deliveredAt?: string | null;
  readAt?: string | null;
  playedAt?: string | null;
}

export function extractGroupAckParticipant(payload: any, exactIds: string[]): string | null {
  const chatCandidates = [
    payload?.chatId,
    payload?.to,
    payload?._data?.Chat,
    payload?._data?.MessageSource?.Chat,
    payload?._data?.Info?.Chat,
    payload?._data?.Receipt?.Chat,
  ]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  const hasGroupChatField = chatCandidates.some((c) => c.endsWith('@g.us'));

  const directCandidates = [
    payload?.participant,
    payload?.id?.participant,
    payload?._data?.SenderAlt,
    payload?._data?.Sender,
    payload?._data?.MessageSource?.SenderAlt,
    payload?._data?.MessageSource?.Sender,
    payload?._data?.Receipt?.SenderAlt,
    payload?._data?.Receipt?.Sender,
    payload?._data?.Info?.SenderAlt,
    payload?._data?.Info?.Sender,
    payload?._data?.participant,
    payload?._data?.key?.participant,
    ...(hasGroupChatField ? [payload?.from] : []),
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed && !lower.endsWith('@g.us') && !lower.startsWith('status@broadcast')) {
        return trimmed;
      }
    }
  }
  for (const idStr of exactIds) {
    const suffixMatch = idStr.match(/@g\.us_[^_]+_(.+)$/i);
    if (suffixMatch?.[1]) {
      const participant = suffixMatch[1].trim();
      const lower = participant.toLowerCase();
      if (participant && !lower.endsWith('@g.us') && !lower.startsWith('status@broadcast')) {
        return participant;
      }
    }
  }
  return null;
}

export function upsertGroupMessageReceiptInMetadata(
  existingMetadataJson: string | null | undefined,
  entry: {
    jid: string;
    phone?: string | null;
    name?: string | null;
    ackStatus: number;
    at: Date;
  }
): string {
  let meta: Record<string, any> = {};
  if (existingMetadataJson) {
    try {
      const parsed = JSON.parse(existingMetadataJson);
      if (parsed && typeof parsed === 'object') meta = parsed;
    } catch {
      meta = {};
    }
  }
  const prevList: GroupMessageReceiptEntry[] = Array.isArray(meta.receipts) ? [...meta.receipts] : [];
  const cleanJid = entry.jid.trim();
  const cleanPhone = entry.phone ? entry.phone.trim() : null;
  const cleanName = entry.name ? entry.name.trim() : null;
  const atIso = entry.at.toISOString();

  const matchIdx = prevList.findIndex((item) => {
    if (!item) return false;
    if (cleanPhone && item.phone && item.phone === cleanPhone) return true;
    return item.jid.toLowerCase() === cleanJid.toLowerCase();
  });

  if (matchIdx >= 0) {
    const existing = prevList[matchIdx];
    const nextAck = Math.max(existing.ackStatus || 0, entry.ackStatus);
    prevList[matchIdx] = {
      jid: existing.jid || cleanJid,
      phone: cleanPhone || existing.phone || null,
      name: cleanName || existing.name || null,
      ackStatus: nextAck,
      deliveredAt: existing.deliveredAt || (entry.ackStatus >= 2 ? atIso : null),
      readAt: existing.readAt || (entry.ackStatus >= 3 ? atIso : null),
      playedAt: existing.playedAt || (entry.ackStatus >= 4 ? atIso : null),
    };
  } else {
    prevList.push({
      jid: cleanJid,
      phone: cleanPhone,
      name: cleanName,
      ackStatus: entry.ackStatus,
      deliveredAt: entry.ackStatus >= 2 ? atIso : null,
      readAt: entry.ackStatus >= 3 ? atIso : null,
      playedAt: entry.ackStatus >= 4 ? atIso : null,
    });
  }

  return JSON.stringify({ ...meta, receipts: prevList });
}

export function upsertReactionInList(
  prevList: Array<any>,
  params: {
    emoji: string;
    actor: string;
    actorName?: string;
    isOutbound: boolean;
  }
): Array<any> {
  const cleanEmoji = String(params.emoji || '').trim();
  const cleanActor = params.isOutbound ? 'CS' : String(params.actor || 'contact').trim();
  const normActorKey = cleanActor.toLowerCase().replace(/:\d+(?=@)/, '');
  const filtered = (Array.isArray(prevList) ? prevList : []).filter((r) => {
    if (!r || !r.emoji) return false;
    if (params.isOutbound) {
      if (r.isOutbound || r.actor === 'CS') return false;
      const rActorNorm = String(r.actor || '').toLowerCase().replace(/:\d+(?=@)/, '');
      const rawParamNorm = String(params.actor || '').toLowerCase().replace(/:\d+(?=@)/, '');
      if (rawParamNorm && rActorNorm && rActorNorm === rawParamNorm) return false;
      return true;
    }
    if (r.isOutbound) return true;
    const rActorNorm = String(r.actor || '').toLowerCase().replace(/:\d+(?=@)/, '');
    return rActorNorm !== normActorKey;
  });
  if (cleanEmoji) {
    filtered.push({
      emoji: cleanEmoji,
      actor: cleanActor,
      ...(params.actorName ? { actorName: params.actorName } : {}),
      isOutbound: params.isOutbound,
    });
  }
  return filtered;
}

export interface PollVoteMetadataEntry {
  voterId: string;
  voterName?: string | null;
  voterPhone?: string | null;
  selectedOptions: string[];
  updatedAt: string;
  fromMe?: boolean;
  voteFailed?: boolean;
}

export interface ExtractedWahaPollVote {
  voteFailed: boolean;
  voteId: string | null;
  pollId: string | null;
  pollStanzaId: string | null;
  chatJid: string | null;
  voterJid: string | null;
  voterPhone: string | null;
  voterName: string | null;
  fromMe: boolean;
  selectedOptions: string[];
  pollQuestion: string | null;
  pollOptions: string[];
  multipleAnswers: boolean;
  timestamp: Date;
}

function normalizePollOptionLabels(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        return String(item.optionName || item.name || item.text || item.title || '').trim();
      }
      return '';
    })
    .filter(Boolean);
}

function isUsableWahaJid(raw: any): raw is string {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'me') return false;
  return s.includes('@') || /^\d{6,16}$/.test(s);
}

function extractStanzaTail(rawId: string | null): string | null {
  if (!rawId) return null;
  const clean = rawId.trim();
  if (!clean) return null;
  const idx = clean.lastIndexOf('_');
  if (idx !== -1 && idx < clean.length - 1) {
    const tail = clean.slice(idx + 1).trim();
    if (tail && !tail.includes('@')) return tail;
  }
  return clean;
}

export function extractWahaPollVoteEvent(event: string, payload: any): ExtractedWahaPollVote {
  const voteFailed = event === 'poll.vote.failed';
  const voteNode = payload?.vote && typeof payload.vote === 'object' ? payload.vote : payload || {};
  const pollNode = payload?.poll && typeof payload.poll === 'object' ? payload.poll : {};

  const voteId = String(voteNode?.id || voteNode?._serialized || payload?.id || '').trim() || null;
  const pollId =
    String(
      pollNode?.id ||
        pollNode?._serialized ||
        voteNode?.pollCreationMessageKey?.id ||
        voteNode?.pollCreationMessageKey?.ID ||
        voteNode?.pollId ||
        payload?.pollId ||
        ''
    ).trim() || null;
  const pollStanzaId = extractStanzaTail(pollId);
  const fromMe = Boolean(voteNode?.fromMe ?? (voteId ? voteId.startsWith('true_') : false));
  const selectedOptions = voteFailed ? [] : normalizePollOptionLabels(voteNode?.selectedOptions);

  const pollConfig = pollNode?.poll && typeof pollNode.poll === 'object' ? pollNode.poll : pollNode;
  const pollQuestion = String(pollConfig?.name || pollConfig?.question || '').trim() || null;
  const pollOptions = normalizePollOptionLabels(pollConfig?.options);
  const multipleAnswers = Boolean(pollConfig?.multipleAnswers);

  const jidCandidates = [
    payload?.chatId,
    pollNode?.chatId,
    pollNode?.fromMe ? pollNode?.to : pollNode?.from,
    pollNode?.to,
    pollNode?.from,
    voteNode?.chatId,
    voteNode?.to,
    voteNode?.from,
  ].filter(isUsableWahaJid);

  const groupCandidate = jidCandidates.find((j) => j.toLowerCase().endsWith('@g.us'));
  const chatJid =
    groupCandidate ||
    (!fromMe && isUsableWahaJid(voteNode?.from) ? voteNode.from.trim() : null) ||
    jidCandidates[0]?.trim() ||
    null;

  const voterCandidates = [
    voteNode?.participantPn,
    voteNode?.participant,
    voteNode?._data?.Info?.SenderAlt,
    voteNode?._data?.Info?.Sender,
    voteNode?.from,
  ].filter(isUsableWahaJid);
  const nonGroupVoter = voterCandidates.find((j) => !j.toLowerCase().endsWith('@g.us'));
  const voterJid =
    nonGroupVoter?.trim() || (!fromMe && chatJid && !chatJid.toLowerCase().endsWith('@g.us') ? chatJid : null);

  let voterPhone: string | null = null;
  if (voterJid && !voterJid.toLowerCase().endsWith('@lid') && !voterJid.toLowerCase().endsWith('@g.us')) {
    voterPhone = normalizePhoneNumber(fromWahaChatId(voterJid)) || null;
  }

  const voterName =
    String(
      voteNode?.pushName ||
        voteNode?.notifyName ||
        payload?.notifyName ||
        voteNode?._data?.Info?.PushName ||
        payload?._data?.Info?.PushName ||
        ''
    ).trim() || null;

  const rawTs = Number(voteNode?.timestamp ?? payload?.timestamp);
  const timestamp =
    Number.isFinite(rawTs) && rawTs > 0
      ? new Date(rawTs > 1_000_000_000_000 ? rawTs : rawTs * 1000)
      : new Date();

  return {
    voteFailed,
    voteId,
    pollId,
    pollStanzaId,
    chatJid,
    voterJid,
    voterPhone,
    voterName,
    fromMe,
    selectedOptions,
    pollQuestion,
    pollOptions,
    multipleAnswers,
    timestamp,
  };
}

export function upsertPollVoteInMetadata(
  prevMeta: Record<string, any> | null | undefined,
  entry: PollVoteMetadataEntry,
  fallbackPoll?: { question?: string | null; options?: string[]; multipleAnswers?: boolean }
): Record<string, any> {
  const safeMeta = prevMeta && typeof prevMeta === 'object' ? { ...prevMeta } : {};
  const existingPoll = safeMeta.poll && typeof safeMeta.poll === 'object' ? { ...safeMeta.poll } : {};
  const mergedOptions =
    Array.isArray(existingPoll.options) && existingPoll.options.length > 0
      ? existingPoll.options
      : fallbackPoll?.options || [];

  const prevVotes: PollVoteMetadataEntry[] = Array.isArray(existingPoll.votes)
    ? existingPoll.votes.filter((v: any) => v && typeof v.voterId === 'string')
    : [];

  const normVoterKey = entry.voterId.trim().toLowerCase();
  const prevMatch = prevVotes.find((v) => v.voterId.trim().toLowerCase() === normVoterKey);

  const nextEntry: PollVoteMetadataEntry =
    entry.voteFailed && prevMatch && prevMatch.selectedOptions.length > 0
      ? {
          ...prevMatch,
          voterName: entry.voterName || prevMatch.voterName,
          voterPhone: entry.voterPhone || prevMatch.voterPhone,
          voteFailed: true,
          updatedAt: entry.updatedAt,
        }
      : {
          ...entry,
          voterName: entry.voterName || prevMatch?.voterName || null,
          voterPhone: entry.voterPhone || prevMatch?.voterPhone || null,
        };

  const nextVotes = [
    ...prevVotes.filter((v) => v.voterId.trim().toLowerCase() !== normVoterKey),
    nextEntry,
  ];

  return {
    ...safeMeta,
    kind: safeMeta.kind || 'POLL',
    poll: {
      question: existingPoll.question || fallbackPoll?.question || 'Polling WhatsApp',
      options: mergedOptions,
      multipleAnswers:
        existingPoll.multipleAnswers !== undefined
          ? Boolean(existingPoll.multipleAnswers)
          : Boolean(fallbackPoll?.multipleAnswers),
      votes: nextVotes,
    },
  };
}

export function normalizeWahaAck(payload: any): number | null {
  if (typeof payload?.ack === 'number' && !Number.isNaN(payload.ack)) {
    return payload.ack;
  }
  if (
    payload?.ack !== undefined &&
    payload?.ack !== null &&
    String(payload.ack).trim() !== '' &&
    !Number.isNaN(Number(payload.ack))
  ) {
    return Number(payload.ack);
  }
  const ackName = String(
    payload?.ackName ||
      (typeof payload?.ack === 'string' ? payload.ack : '') ||
      payload?._data?.Type ||
      payload?._data?.type ||
      ''
  )
    .toUpperCase()
    .trim();
  if (ackName === 'READ' || ackName === 'READ-SELF') return 3;
  if (ackName === 'PLAYED') return 4;
  if (ackName === 'DEVICE' || ackName === 'DELIVERED' || ackName === 'DELIVERY') return 2;
  if (ackName === 'SERVER' || ackName === 'SENT') return 1;
  if (ackName === 'ERROR' || ackName === 'FAILED') return -1;
  if (ackName === 'PENDING') return 0;
  return null;
}

export default async function wahaRouter(fastify: FastifyInstance) {
  const requireWahaRead = requirePermission('settings', 'conversations', 'broadcasts', 'contacts');
  const requireWahaManage = requirePermission('settings.edit');

  // GET WAHA server & session status
  fastify.get('/status', { preHandler: requireWahaRead }, async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const status = await wahaService.getStatus(resolveRequestPublicBase(req));
      return reply.send({ success: true, data: status });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // GET recent WAHA webhook & background sync logs (strictly scoped to registered sessions of this company)
  fastify.get<{
    Querystring: { session?: string };
  }>('/logs', { preHandler: requireWahaRead }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const sessionFilter = req.query?.session ? String(req.query.session).trim() : null;
      const allowedSessions = await wahaService.getRegisteredSessionsForCompany(companyId);
      const logs = wahaService.getWebhookEventLog(companyId, 100, {
        session: sessionFilter,
        allowedSessions,
      });
      return reply.send({ success: true, data: logs });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // DELETE clear WAHA logs for current company
  fastify.delete('/logs', { preHandler: requireWahaManage }, async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const companyId = getRequestCompanyId(req);
      wahaService.clearWebhookEventLog(companyId);
      return reply.send({ success: true });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST manually sync CRM webhook URL to WAHA sessions
  fastify.post('/webhook/sync', { preHandler: requireWahaManage }, async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const result = await wahaService.syncSessionWebhooks(resolveRequestPublicBase(req));
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // GET all WAHA sessions (excludes ignored sessions by default unless includeIgnored=1|true)
  fastify.get<{
    Querystring: { includeIgnored?: string };
  }>('/sessions', { preHandler: requireWahaRead }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const lic = await licenseService.getLicense(companyId, false);
      const maxLimit = lic.features.maxSessionIdentitySwitches || 2;
      const includeIgnored =
        req.query?.includeIgnored === '1' || req.query?.includeIgnored === 'true';
      const data = await wahaService.listSessions(resolveRequestPublicBase(req), {
        includeIgnored,
      });
      const sessionsWithIdentity = await Promise.all(
        data.sessions.map(async (s) => {
          const ident = await SessionIdentityService.getIdentityInfo(companyId, s.name, maxLimit);
          return {
            ...s,
            identityInfo: ident,
          };
        })
      );
      return reply.send({
        success: true,
        data: {
          ...data,
          sessions: sessionsWithIdentity,
        },
      });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST ignore or re-enable a WAHA session in CRM (detaches/re-attaches CRM webhook without deleting on WAHA)
  fastify.post<{
    Body: { session: string; ignored: boolean };
  }>('/sessions/ignore', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const sessionName = String(req.body?.session || '').trim();
      if (!sessionName) {
        return reply.status(400).send({
          success: false,
          error: 'Nama sesi wajib diisi',
        });
      }
      const ignored = Boolean(req.body?.ignored);
      const result = await wahaService.setSessionIgnored(
        sessionName,
        ignored,
        resolveRequestPublicBase(req),
        companyId
      );
      liveEvents.emit('waha:status', {
        action: ignored ? 'ignore' : 'unignore',
        session: sessionName,
      }, companyId);
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 400).send({ success: false, error: error.message });
    }
  });

  // POST create & start a new WAHA session (gated by multiSession / maxSessions license)
  fastify.post<{
    Body: { name: string; setActive?: boolean };
  }>('/sessions', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const { name, setActive = true } = req.body || {};
      const clean = (name || '').trim();
      if (!clean || !/^[a-zA-Z0-9_-]+$/.test(clean)) {
        return reply.status(400).send({
          success: false,
          error: 'Nama sesi hanya boleh huruf, angka, tanda hubung (-), atau underscore (_)',
        });
      }
      const companyId = getRequestCompanyId(req);
      const lic = await licenseService.assertLicenseActive(companyId);
      const resolvedTarget = await wahaService.resolveSessionName(clean);

      let existingCount = 0;
      let alreadyExists = false;
      try {
        const listed = await wahaService.listSessions();
        existingCount = listed.sessions.length;
        alreadyExists = listed.sessions.some(
          (s) => s.name === clean || s.name === resolvedTarget
        );
      } catch {
        // Ignore if WAHA hasn't returned sessions yet
      }

      if (!alreadyExists && existingCount >= 1) {
        if (!lic.features.multiSession) {
          return reply.status(403).send({
            success: false,
            code: 'FEATURE_LOCKED',
            feature: 'multiSession',
            error: `Fitur Multi-Sesi WhatsApp terkunci pada paket "${lic.plan}". Upgrade ke Pro Bulanan atau Enterprise untuk menambah sesi lebih dari 1.`,
          });
        }
        if (existingCount >= lic.features.maxSessions) {
          return reply.status(403).send({
            success: false,
            code: 'QUOTA_EXCEEDED',
            feature: 'multiSession',
            error: `Batas maksimal ${lic.features.maxSessions} sesi WhatsApp untuk paket "${lic.plan}" telah tercapai.`,
          });
        }
      }

      const result = await wahaService.createAndStartSession(clean, setActive);
      liveEvents.emit('waha:status', { action: 'create', session: resolvedTarget });
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 400).send({ success: false, error: error.message });
    }
  });

  // POST switch active WAHA session
  fastify.post<{
    Body: { session: string };
  }>('/sessions/active', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const active = await wahaService.setActiveSession(req.body?.session || '');
      liveEvents.emit('waha:status', { action: 'switch', session: active });
      return reply.send({ success: true, data: { activeSession: active } });
    } catch (error: any) {
      return reply.status(error.statusCode || 400).send({ success: false, error: error.message });
    }
  });

  // DELETE remove a WAHA session
  fastify.delete<{
    Params: { name: string };
  }>('/sessions/:name', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const result = await wahaService.deleteSession(req.params.name);
      liveEvents.emit('waha:status', { action: 'delete', session: req.params.name });
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // GET QR code
  fastify.get<{
    Querystring: { session?: string };
  }>('/qr', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const qrData = await wahaService.getQrCode(req.query?.session);
      return reply.send({ success: true, data: qrData });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST start session
  fastify.post<{
    Body: { session?: string } | undefined;
  }>('/session/start', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const result = await wahaService.startSession(req.body?.session);
      liveEvents.emit('waha:status', { action: 'start', session: req.body?.session });
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST stop session
  fastify.post<{
    Body: { session?: string } | undefined;
  }>('/session/stop', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const result = await wahaService.stopSession(req.body?.session);
      liveEvents.emit('waha:status', { action: 'stop', session: req.body?.session });
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST logout session
  fastify.post<{
    Body: { session?: string } | undefined;
  }>('/session/logout', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const session = req.body?.session || 'default';
      const result = await wahaService.logoutSession(session);
      await SessionIdentityService.recordSessionLogout(companyId, session);
      liveEvents.emit('waha:status', { action: 'logout', session });
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // GET session identity info & quota limit
  fastify.get<{
    Querystring: { session?: string };
  }>('/session/identity-info', { preHandler: requireWahaRead }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const session = req.query?.session || 'default';
      const lic = await licenseService.getLicense(companyId, false);
      const maxLimit = lic.features.maxSessionIdentitySwitches || 2;
      const data = await SessionIdentityService.getIdentityInfo(companyId, session, maxLimit);
      return reply.send({ success: true, data });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // POST simulate identity switch (logout & login with new phone)
  fastify.post<{
    Body: { session?: string; newPhone: string };
  }>('/session/simulate-switch', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const session = req.body?.session || 'default';
      const newPhone = (req.body?.newPhone || '').trim();
      if (!newPhone) {
        return reply.status(400).send({
          success: false,
          error: 'Nomor WhatsApp baru wajib diisi untuk simulasi pergantian identitas sesi',
        });
      }
      const lic = await licenseService.getLicense(companyId, false);
      const maxLimit = lic.features.maxSessionIdentitySwitches || 2;
      const result = await SessionIdentityService.simulateSwitchIdentity(
        companyId,
        session,
        newPhone,
        maxLimit
      );
      if (!result.allowed) {
        return reply.status(403).send({ success: false, error: result.error, data: result });
      }
      liveEvents.emit('waha:status', { action: 'identity-switch', session, result }, companyId);
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST simulate restore last allowed identity
  fastify.post<{
    Body: { session?: string };
  }>('/session/simulate-restore', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const session = req.body?.session || 'default';
      const result = await SessionIdentityService.simulateRestoreLastIdentity(companyId, session);
      liveEvents.emit('waha:status', { action: 'identity-restore', session, result }, companyId);
      return reply.send({ success: true, data: result });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST simulate reset identity history (for testing)
  fastify.post<{
    Body: { session?: string };
  }>('/session/simulate-reset', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      const session = req.body?.session || 'default';
      await SessionIdentityService.resetIdentityHistory(companyId, session);
      liveEvents.emit('waha:status', { action: 'identity-reset', session }, companyId);
      return reply.send({ success: true });
    } catch (error: any) {
      return reply.status(error.statusCode || 500).send({ success: false, error: error.message });
    }
  });

  // POST test send message
  fastify.post<{
    Body: { phone: string; message: string; session?: string };
  }>('/send-test', { preHandler: requireWahaManage }, async (req, reply) => {
    try {
      const { phone, message, session } = req.body;
      if (!phone || !message) {
        return reply.status(400).send({ success: false, error: 'Phone dan message wajib diisi' });
      }
      const result = await wahaService.sendTextMessage(phone, message, session?.trim() || undefined);
      return reply.send({ success: result.success, error: result.error, data: result });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // WAHA Webhook Receiver
  fastify.post('/webhook', async (req: FastifyRequest<{
    Querystring: { companyId?: string };
    Body: { event: string; session?: string; me?: { id?: string; pushName?: string }; payload: any };
  }>, reply: FastifyReply) => {
    const { event, session: webhookSession, payload } = req.body || {};
    const reqPublicBase = resolveRequestPublicBase(req);
    const queryCompanyId = String(req.query?.companyId || '').trim();
    const sessionHint = webhookSession
      ? String(webhookSession).trim()
      : payload?.name
      ? String(payload.name).trim()
      : null;
    const resolvedCompanyId =
      queryCompanyId || (await wahaService.resolveCompanyIdForWebhookSession(sessionHint));

    if (!resolvedCompanyId) {
      return reply.status(200).send({
        success: true,
        ignored: true,
        reason: 'unregistered_session',
      });
    }

    const companyId = resolvedCompanyId;

    return await runWithCompany(companyId, async () => {
    try {
      if (sessionHint) {
        const isIgnored = await wahaService.isSessionIgnored(sessionHint, companyId);
        if (isIgnored) {
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event: event || 'unknown',
            session: sessionHint,
            from: null,
            outcome: 'IGNORED',
            note: 'Sesi diabaikan di pengaturan WAHA CRM',
          }, companyId);
          return reply.status(200).send({
            success: true,
            ignored: true,
            reason: 'session_ignored',
          });
        }
        const isRegistered = await wahaService.isSessionRegisteredForCompany(sessionHint, companyId);
        if (!isRegistered) {
          return reply.status(200).send({
            success: true,
            ignored: true,
            reason: 'session_not_registered_for_company',
          });
        }
      }

      console.log(`[WAHA Webhook][${companyId}] Received event: ${event}`);

      if (sessionHint && (event === 'message' || event === 'session.status')) {
        void wahaService
          .ensureSessionHasFullWebhooks(sessionHint, reqPublicBase, companyId)
          .catch(() => {});
      }

      try {
        await wahaService.verifyActiveExternalGowsIfNeeded();
      } catch (engineErr: any) {
        if (engineErr?.code === 'WAHA_ENGINE_NOT_GOWS') {
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event: event || 'unknown',
            session: webhookSession || payload?.name || null,
            from: null,
            outcome: 'IGNORED',
            note: engineErr.message,
          }, companyId);
          return reply.status(422).send({ success: false, error: engineErr.message });
        }
      }

      if (event === 'session.status') {
        const sessName = webhookSession || payload?.name || 'default';
        if (payload?.status === 'WORKING' && payload?.me?.id) {
          void wahaService
            .resolveSessionPrivacy(sessName, companyId)
            .then((rule) => wahaService.syncSessionPrivacyToWaha(sessName, rule))
            .catch(() => {});
          try {
            const lic = await licenseService.getLicense(companyId, false);
            const maxLimit = lic.features.maxSessionIdentitySwitches || 2;
            const evalRes = await SessionIdentityService.evaluateSessionIdentity(
              companyId,
              sessName,
              payload.me.id,
              maxLimit
            );
            if (!evalRes.allowed) {
              console.warn(`[WAHA] Session "${sessName}" melebihi batas pergantian identitas: ${evalRes.error}`);
              liveEvents.emit('waha:status', {
                action: 'identity-blocked',
                session: sessName,
                error: evalRes.error,
                lastIdentity: evalRes.lastIdentity,
              }, companyId);
            }
          } catch {
            // ignore
          }
        } else if (payload?.status === 'STOPPED' || payload?.status === 'FAILED') {
          void SessionIdentityService.recordSessionLogout(companyId, sessName).catch(() => {});
        }

        wahaService.recordWebhookEvent({
          receivedAt: new Date().toISOString(),
          event,
          session: sessName,
          from: null,
          outcome: 'PROCESSED',
          note: `Status sesi: ${payload?.status || '-'}`,
        }, companyId);
        liveEvents.emit('waha:status', {
          action: 'webhook',
          session: sessName,
          status: payload?.status,
        }, companyId);
      }

      // 0. Incoming WhatsApp Calls (call.received / call.accepted / call.rejected)
      if ((event === 'call.received' || event === 'call.accepted' || event === 'call.rejected') && payload) {
        const sessName = sessionHint || 'default';
        const callFrom = String(payload.from || payload.chatId || '').trim();
        const callId = String(payload.id || payload.callId || '').trim();
        const isVideo = Boolean(payload.isVideo || payload.video);

        if (event === 'call.received' && callFrom) {
          const callRes = await callService.handleWahaInboundCall({
            companyId,
            session: sessName,
            callId,
            from: callFrom,
            isVideo,
            publicBaseUrl: reqPublicBase,
          });
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event,
            session: sessName,
            from: callFrom,
            outcome: 'PROCESSED',
            note: callRes.skippedReply
              ? 'Panggilan masuk ditolak (cooldown balasan aktif)'
              : 'Panggilan masuk dialihkan ke tautan ruang panggilan CRM',
          }, companyId);
        } else {
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event,
            session: sessName,
            from: callFrom || null,
            outcome: 'PROCESSED',
            note: `Event panggilan: ${event}`,
          }, companyId);
        }
        return reply.status(200).send({ success: true });
      }

      // 1. Delivery & Read Receipts (message.ack)
      if (event === 'message.ack' && payload) {
        const ackValue = normalizeWahaAck(payload); // 1 = SERVER/SENT, 2 = DELIVERED, 3 = READ, 4 = PLAYED
        const { exactIds, stanzaIds } = extractWahaMessageIds(payload);
        const allIds = Array.from(new Set([...exactIds, ...stanzaIds]));
        const now = new Date();

        if (ackValue !== null && allIds.length > 0) {
          const recipientConditions = [
            inArray(campaignRecipients.wahaMessageId, allIds),
            ...stanzaIds.map((stanza) => like(campaignRecipients.wahaMessageId, `%_${stanza}`)),
          ];

          const recList = await db
            .select()
            .from(campaignRecipients)
            .where(and(eq(campaignRecipients.companyId, companyId), or(...recipientConditions)));

          for (const recipient of recList) {
            const currentAck = recipient.ackStatus ?? 0;
            if (ackValue > currentAck) {
              const updateData: any = { ackStatus: ackValue, updatedAt: now };

              if (ackValue >= 2 && !recipient.deliveredAt) {
                updateData.deliveredAt = now;
                await db
                  .update(campaigns)
                  .set({
                    deliveredCount: sql`${campaigns.deliveredCount} + 1`,
                    updatedAt: now,
                  })
                  .where(and(eq(campaigns.id, recipient.campaignId), eq(campaigns.companyId, companyId)));
              }

              if (ackValue === 2) {
                updateData.status = 'DELIVERED';
              } else if (ackValue >= 3) {
                updateData.status = 'READ';
                if (!recipient.readAt) {
                  updateData.readAt = now;
                  await db
                    .update(campaigns)
                    .set({
                      readCount: sql`${campaigns.readCount} + 1`,
                      updatedAt: now,
                    })
                    .where(and(eq(campaigns.id, recipient.campaignId), eq(campaigns.companyId, companyId)));
                }
              }

              await db
                .update(campaignRecipients)
                .set(updateData)
                .where(eq(campaignRecipients.id, recipient.id));
            }
          }

          // Update ChatMessages if matched (never downgrade ackStatus) and record per-participant group receipts
          const chatConditions = [
            inArray(chatMessages.wahaMessageId, allIds),
            ...stanzaIds.flatMap((stanza) => {
              const escaped = stanza.replace(/[\\%_]/g, '\\$&');
              return [
                like(chatMessages.wahaMessageId, `%_${escaped}`),
                like(chatMessages.wahaMessageId, `%_${escaped}_%`),
              ];
            }),
          ];
          const matchedChatMsgs = await db
            .select({
              id: chatMessages.id,
              conversationId: chatMessages.conversationId,
              ackStatus: chatMessages.ackStatus,
              wahaSession: chatMessages.wahaSession,
              metadataJson: chatMessages.metadataJson,
            })
            .from(chatMessages)
            .where(and(eq(chatMessages.companyId, companyId), or(...chatConditions)))
            .limit(10);

          const ackFrom = String(
            payload?.from ||
              payload?.to ||
              payload?.chatId ||
              payload?._data?.Chat ||
              payload?._data?.MessageSource?.Chat ||
              payload?._data?.Info?.Chat ||
              payload?._data?.Receipt?.Chat ||
              ''
          ).toLowerCase();
          const receiptSubType = String(
            payload?._data?.Type || payload?._data?.Receipt?.Type || payload?._data?.type || ''
          )
            .trim()
            .toLowerCase();
          const isSelfSyncReceipt = receiptSubType === 'read-self' || receiptSubType === 'sender';

          let isGroupAck =
            ackFrom.endsWith('@g.us') ||
            String(payload?.chatId || '').toLowerCase().endsWith('@g.us') ||
            String(payload?._data?.Chat || '').toLowerCase().endsWith('@g.us') ||
            exactIds.some((idVal) => idVal.toLowerCase().includes('@g.us'));

          if (!isGroupAck && matchedChatMsgs.length > 0) {
            const convIds = Array.from(new Set(matchedChatMsgs.map((m) => m.conversationId)));
            const grpConvs = await db
              .select({ id: conversations.id })
              .from(conversations)
              .where(
                and(
                  eq(conversations.companyId, companyId),
                  inArray(conversations.id, convIds),
                  eq(conversations.isGroup, true)
                )
              )
              .limit(1);
            if (grpConvs.length > 0) isGroupAck = true;
          }

          let groupReceiptParticipant: {
            jid: string;
            phone: string | null;
            name: string | null;
          } | null = null;

          if (isGroupAck && !isSelfSyncReceipt && ackValue >= 2 && matchedChatMsgs.length > 0) {
            const pJid = extractGroupAckParticipant(payload, exactIds);
            if (pJid) {
              const ackSession = webhookSession || matchedChatMsgs[0].wahaSession || undefined;
              const meInfo = req.body?.me as { id?: string | null; lid?: string | null } | undefined;
              const selfUser = meInfo?.id ? fromWahaChatId(meInfo.id).toLowerCase() : '';
              const selfLidUser = meInfo?.lid ? fromWahaChatId(meInfo.lid).toLowerCase() : '';
              const pUser = fromWahaChatId(pJid).toLowerCase();
              const isSelfParticipant = Boolean(
                (selfUser && pUser === selfUser) || (selfLidUser && pUser === selfLidUser)
              );

              if (!isSelfParticipant) {
                let pPhone: string | null = null;
                let lidName: string | null = null;
                const lowerP = pJid.toLowerCase();
                if (lowerP.endsWith('@lid')) {
                  const resolved = await wahaService
                    .resolveLidIdentity(ackSession, pJid)
                    .catch(() => ({ phone: null, name: null }));
                  pPhone = resolved.phone;
                  lidName = resolved.name;
                } else {
                  const rawDigits = fromWahaChatId(pJid);
                  pPhone = rawDigits ? normalizePhoneNumber(rawDigits) || null : null;
                }
                let pName: string | null =
                  String(
                    payload?.notifyName ||
                      payload?._data?.notifyName ||
                      payload?._data?.Info?.PushName ||
                      lidName ||
                      ''
                  ).trim() || null;
                if (pPhone) {
                  const variants = Array.from(
                    new Set([pPhone, `+${pPhone}`, pPhone.startsWith('62') ? `0${pPhone.slice(2)}` : ''].filter(Boolean))
                  );
                  const cRow = await db
                    .select({ namaLengkap: contacts.namaLengkap })
                    .from(contacts)
                    .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                    .limit(1);
                  if (cRow[0]?.namaLengkap) {
                    pName = cRow[0].namaLengkap;
                  }
                }
                groupReceiptParticipant = { jid: pJid, phone: pPhone, name: pName };
              }
            }
          }

          const updatedConvIds = new Set<string>();
          for (const mRow of matchedChatMsgs) {
            const updateFields: Record<string, any> = {};
            if (!isSelfSyncReceipt && ackValue > (mRow.ackStatus ?? 0)) {
              updateFields.ackStatus = ackValue;
              updateFields.status = ackValue >= 3 ? 'READ' : ackValue === 2 ? 'DELIVERED' : 'SENT';
              if (ackValue >= 2) updateFields.deliveredAt = now;
              if (ackValue >= 3) updateFields.readAt = now;
            }
            if (groupReceiptParticipant) {
              updateFields.metadataJson = upsertGroupMessageReceiptInMetadata(mRow.metadataJson, {
                jid: groupReceiptParticipant.jid,
                phone: groupReceiptParticipant.phone,
                name: groupReceiptParticipant.name,
                ackStatus: ackValue,
                at: now,
              });
            }
            if (Object.keys(updateFields).length > 0) {
              await db
                .update(chatMessages)
                .set(updateFields)
                .where(eq(chatMessages.id, mRow.id));
              updatedConvIds.add(mRow.conversationId);
            }
          }
          for (const cId of updatedConvIds) {
            liveEvents.emit('conversations:update', { conversationId: cId }, companyId);
          }

          // Record real-time WhatsApp Status/Story viewer receipts
          const isStatusAck =
            ackFrom === 'status@broadcast' ||
            exactIds.some((idVal) => idVal.toLowerCase().includes('status@broadcast'));
          if (isStatusAck && ackValue >= 2) {
            const viewerJid = extractStatusAckParticipant(payload, exactIds);
            if (viewerJid) {
              const statusPostConditions = [
                inArray(scheduledPosts.externalPostId, allIds),
                ...stanzaIds.map((stanza) => like(scheduledPosts.externalPostId, `%_${stanza}%`)),
                ...stanzaIds.map((stanza) => eq(scheduledPosts.externalPostId, stanza)),
              ];
              const matchedStatusPosts = await db
                .select({ id: scheduledPosts.id, wahaSession: scheduledPosts.wahaSession })
                .from(scheduledPosts)
                .where(
                  and(
                    eq(scheduledPosts.companyId, companyId),
                    eq(scheduledPosts.channel, 'WHATSAPP_STATUS'),
                    or(...statusPostConditions)
                  )
                );

              let viewerPhone: string | null = null;
              const lowerViewer = viewerJid.toLowerCase();
              if (lowerViewer.endsWith('@lid')) {
                viewerPhone = await wahaService
                  .resolveLidToPhone(webhookSession || matchedStatusPosts[0]?.wahaSession || undefined, viewerJid)
                  .catch(() => null);
              } else {
                const rawDigits = fromWahaChatId(viewerJid);
                viewerPhone = rawDigits ? normalizePhoneNumber(rawDigits) || null : null;
              }

              for (const stPost of matchedStatusPosts) {
                await upsertWhatsappStatusView({
                  postId: stPost.id,
                  viewerJid,
                  viewerPhone,
                  sessionName: webhookSession || stPost.wahaSession || null,
                  ackStatus: ackValue,
                  viewedAt: now,
                });
              }
              if (matchedStatusPosts.length > 0) {
                liveEvents.emit('posts:update', {
                  statusPostIds: matchedStatusPosts.map((p) => p.id),
                  ack: ackValue,
                }, companyId);
              }
            }
          }

          console.log(
            `[WAHA Webhook] message.ack session=${webhookSession || '-'} ack=${ackValue} ids=${allIds.join(',')} matchedRecipients=${recList.length}`
          );
        }
        wahaService.recordWebhookEvent({
          receivedAt: now.toISOString(),
          event,
          session: webhookSession || null,
          from: exactIds[0] || null,
          outcome: 'PROCESSED',
          note: `Ack=${ackValue ?? '-'}`,
        }, companyId);
        liveEvents.emit('tracking:update', { ack: ackValue, msgId: exactIds[0] }, companyId);
        liveEvents.emit('conversations:update', { ack: ackValue, msgId: exactIds[0] }, companyId);
      }

      // 1b. Typing & Presence Updates (presence.update)
      if (event === 'presence.update' && payload) {
        const parsedPresence = extractWahaPresenceDetail(payload);
        if (parsedPresence) {
          const isGroupPresence = parsedPresence.isGroup;
          const normSession = (webhookSession || '').trim().toLowerCase();
          let matchedConv: { id: string; wahaSession: string | null } | undefined;
          let participantName: string | null = null;
          let participantPhone: string | null = null;
          let participantAvatarUrl: string | null = null;

          if (isGroupPresence) {
            const groupConvs = await db
              .select({ id: conversations.id, wahaSession: conversations.wahaSession })
              .from(conversations)
              .where(
                and(
                  eq(conversations.companyId, companyId),
                  eq(conversations.channel, 'WHATSAPP'),
                  eq(conversations.externalThreadId, parsedPresence.chatId)
                )
              )
              .orderBy(desc(conversations.updatedAt));
            matchedConv =
              (normSession
                ? groupConvs.find((c) => (c.wahaSession || '').trim().toLowerCase() === normSession)
                : undefined) || groupConvs[0];

            if (matchedConv && parsedPresence.participantJid) {
              const rawPart = parsedPresence.participantJid;
              let resolvedPhone: string | undefined = extractPhoneCandidatesFromWahaPayload({
                from: rawPart,
              })[0];
              if (!resolvedPhone && rawPart.toLowerCase().endsWith('@lid')) {
                resolvedPhone =
                  (await wahaService
                    .resolveLidToPhone(webhookSession || undefined, rawPart)
                    .catch(() => null)) || undefined;
              }
              participantPhone = resolvedPhone || null;
              if (resolvedPhone) {
                const variants = Array.from(
                  new Set([
                    resolvedPhone,
                    `+${resolvedPhone}`,
                    resolvedPhone.startsWith('62') ? `0${resolvedPhone.slice(2)}` : '',
                  ].filter(Boolean))
                );
                const partContacts = await db
                  .select({
                    namaLengkap: contacts.namaLengkap,
                    profilePictureUrl: contacts.profilePictureUrl,
                  })
                  .from(contacts)
                  .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                  .limit(1);
                if (partContacts[0]) {
                  participantName = partContacts[0].namaLengkap || null;
                  participantAvatarUrl = partContacts[0].profilePictureUrl || null;
                }
              }
              if (!participantName) {
                const fallbackPush = String(
                  payload?.notifyName || payload?._data?.PushName || ''
                ).trim();
                participantName =
                  fallbackPush || (participantPhone ? `+${participantPhone}` : 'Anggota Grup');
              }
            }
          } else {
            let phoneCandidate: string | undefined = extractPhoneCandidatesFromWahaPayload({
              from: parsedPresence.chatId,
              ...payload,
            })[0];
            if (!phoneCandidate && parsedPresence.chatId.toLowerCase().endsWith('@lid')) {
              phoneCandidate =
                (await wahaService
                  .resolveLidToPhone(webhookSession || undefined, parsedPresence.chatId)
                  .catch(() => null)) || undefined;
            }
            let matchedContactId: string | null = null;

            if (phoneCandidate) {
              const variants = Array.from(
                new Set([
                  phoneCandidate,
                  `+${phoneCandidate}`,
                  phoneCandidate.startsWith('62') ? `0${phoneCandidate.slice(2)}` : '',
                ].filter(Boolean))
              );
              const found = await db
                .select({ id: contacts.id })
                .from(contacts)
                .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                .limit(1);
              matchedContactId = found[0]?.id || null;
            }

            if (!matchedContactId) {
              const idRow = await db
                .select({ contactId: contactIdentities.contactId })
                .from(contactIdentities)
                .where(
                  and(
                    eq(contactIdentities.companyId, companyId),
                    eq(contactIdentities.channel, 'WHATSAPP'),
                    eq(contactIdentities.externalId, parsedPresence.chatId)
                  )
                )
                .limit(1);
              matchedContactId = idRow[0]?.contactId || null;
            }

            if (matchedContactId) {
              const convCandidates = await db
                .select({ id: conversations.id, wahaSession: conversations.wahaSession })
                .from(conversations)
                .where(
                  and(
                    eq(conversations.companyId, companyId),
                    eq(conversations.contactId, matchedContactId),
                    eq(conversations.channel, 'WHATSAPP')
                  )
                )
                .orderBy(desc(conversations.updatedAt));
              matchedConv =
                (normSession
                  ? convCandidates.find((c) => (c.wahaSession || '').trim().toLowerCase() === normSession)
                  : undefined) || convCandidates[0];
            } else {
              const threadConvs = await db
                .select({ id: conversations.id, wahaSession: conversations.wahaSession })
                .from(conversations)
                .where(
                  and(
                    eq(conversations.companyId, companyId),
                    eq(conversations.channel, 'WHATSAPP'),
                    eq(conversations.externalThreadId, parsedPresence.chatId)
                  )
                )
                .orderBy(desc(conversations.updatedAt));
              matchedConv =
                (normSession
                  ? threadConvs.find((c) => (c.wahaSession || '').trim().toLowerCase() === normSession)
                  : undefined) || threadConvs[0];
            }
          }

          if (matchedConv) {
            liveEvents.emit('conversations:presence', {
              conversationId: matchedConv.id,
              presence: parsedPresence.status,
              isGroup: isGroupPresence,
              participantKey: parsedPresence.participantJid || participantPhone || 'contact',
              participantName,
              participantPhone,
              participantAvatarUrl,
              session: webhookSession || null,
              updatedAt: new Date().toISOString(),
            }, companyId);
          }
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event: 'presence.update',
            session: webhookSession || null,
            from: parsedPresence.chatId,
            outcome: matchedConv ? 'PROCESSED' : 'IGNORED',
            statusCode: 200,
            payload: req.body,
            note: matchedConv
              ? `Presence: ${parsedPresence.status}`
              : `Presence (${parsedPresence.status}) tidak cocok dengan percakapan`,
          }, companyId);
        } else {
          wahaService.recordWebhookEvent({
            receivedAt: new Date().toISOString(),
            event: 'presence.update',
            session: webhookSession || null,
            from: String(payload?.id || payload?.chatId || payload?.from || '').trim() || null,
            outcome: 'IGNORED',
            statusCode: 200,
            payload: req.body,
            note: 'Payload presence.update tidak dikenali',
          }, companyId);
        }
      }

      // 1c. Message Reactions (message.reaction), Revocations (message.revoked), & Edits (message.edited)
      if ((event === 'message.reaction' || event === 'message.revoked' || event === 'message.edited') && payload) {
        const now = new Date();
        if (event === 'message.edited') {
          const editInfo = extractWahaEditInfo(payload, true);
          if (editInfo) {
            const cleanTarget = editInfo.targetMessageId;
            const stanzaPart = cleanTarget.includes('_') ? cleanTarget.split('_').pop() || cleanTarget : cleanTarget;
            const targetMsgs = await db
              .select()
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.companyId, companyId),
                  or(
                    eq(chatMessages.wahaMessageId, cleanTarget),
                    eq(chatMessages.wahaMessageId, stanzaPart),
                    like(chatMessages.wahaMessageId, `%_${stanzaPart}`),
                    like(chatMessages.wahaMessageId, `%_${stanzaPart}_%`)
                  )
                )
              )
              .limit(10);
            const scopedTarget = pickSessionScopedMessage(targetMsgs, webhookSession);
            if (scopedTarget) {
              let prevMeta: Record<string, any> = {};
              if (scopedTarget.metadataJson) {
                try {
                  prevMeta = JSON.parse(scopedTarget.metadataJson);
                } catch {
                  prevMeta = {};
                }
              }
              const editFromMe = isWahaFromMe(payload?.after || payload);
              const rawPushName = String(
                payload?.after?.pushName ||
                  payload?.before?.pushName ||
                  payload?.pushName ||
                  payload?._data?.Info?.PushName ||
                  ''
              ).trim();
              const editedByLabel = editFromMe
                ? scopedTarget.senderName || 'WhatsApp'
                : rawPushName || scopedTarget.senderName || 'Pengirim';
              const nowIso = now.toISOString();
              const prevHistory: Array<{ body: string; editedAt: string; editedBy?: string }> = Array.isArray(
                prevMeta.editHistory
              )
                ? prevMeta.editHistory
                : [];
              const nextHistory =
                scopedTarget.body !== editInfo.newBody
                  ? [...prevHistory, { body: scopedTarget.body, editedAt: nowIso, editedBy: editedByLabel }].slice(-10)
                  : prevHistory;

              await db
                .update(chatMessages)
                .set({
                  body: editInfo.newBody,
                  metadataJson: JSON.stringify({
                    ...prevMeta,
                    edited: true,
                    editedAt: nowIso,
                    editedBy: editedByLabel,
                    editedBySender: !editFromMe,
                    editHistory: nextHistory,
                  }),
                })
                .where(eq(chatMessages.id, scopedTarget.id));

              const latestMsgRows = await db
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(
                  and(
                    eq(chatMessages.conversationId, scopedTarget.conversationId),
                    ne(chatMessages.messageType, 'ACTIVITY'),
                    ne(chatMessages.messageType, 'NOTE')
                  )
                )
                .orderBy(desc(chatMessages.createdAt))
                .limit(1);
              if (latestMsgRows[0]?.id === scopedTarget.id) {
                await db
                  .update(conversations)
                  .set({
                    lastMessage: editInfo.newBody,
                    updatedAt: now,
                  })
                  .where(eq(conversations.id, scopedTarget.conversationId));
              }
              liveEvents.emit('conversations:update', { conversationId: scopedTarget.conversationId }, companyId);
            }
          }
          return reply.send({ success: true, message: 'Message edit processed' });
        }

        const richReaction = extractInboundWahaRichData(payload, {
          hasMedia: false,
          rawMediaUrl: null,
          inlineBase64: null,
          mimetype: null,
          mediaType: null,
          mediaName: null,
          isSticker: false,
        });

        const targetIdCandidate =
          event === 'message.reaction'
            ? richReaction.reaction?.targetMessageId || payload?.reaction?.messageId || null
            : richReaction.revokedTargetId ||
              payload?.revokedMessageId ||
              payload?.before?.id ||
              payload?.before?._data?.Info?.ID ||
              payload?.before?._data?.key?.id ||
              payload?.before?._data?.id?._serialized ||
              payload?.after?.revokedMessageId ||
              payload?.after?._data?.Message?.protocolMessage?.Key?.ID ||
              payload?.after?._data?.Message?.protocolMessage?.key?.id ||
              payload?.after?._data?.message?.protocolMessage?.key?.id ||
              payload?._data?.protocolMessageKey?.id ||
              payload?.id ||
              null;

        if (targetIdCandidate) {
          const cleanTarget = String(targetIdCandidate).trim();
          const stanzaPart = cleanTarget.includes('_') ? cleanTarget.split('_').pop() || cleanTarget : cleanTarget;
          const targetMsgs = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                or(
                  eq(chatMessages.wahaMessageId, cleanTarget),
                  eq(chatMessages.wahaMessageId, stanzaPart),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}`),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}_%`)
                )
              )
            )
            .limit(10);
          const scopedTarget = pickSessionScopedMessage(targetMsgs, webhookSession);
          if (scopedTarget) {
            const targetMsg = scopedTarget;
            let prevMeta: Record<string, any> = {};
            if (targetMsg.metadataJson) {
              try {
                prevMeta = JSON.parse(targetMsg.metadataJson);
              } catch {
                prevMeta = {};
              }
            }

            if (event === 'message.reaction') {
              const reactionFromMe = isWahaFromMe(payload);
              const actor = String(payload?.participant || payload?.from || 'contact').trim();
              const actorName = String(payload?.pushName || payload?._data?.Info?.PushName || '').trim() || undefined;
              const emoji = String(richReaction.reaction?.emoji ?? payload?.reaction?.text ?? '').trim();
              const prevList: Array<any> = Array.isArray(prevMeta.reactions) ? prevMeta.reactions : [];
              const filtered = upsertReactionInList(prevList, {
                emoji,
                actor,
                actorName: reactionFromMe ? undefined : actorName,
                isOutbound: reactionFromMe,
              });
              await db
                .update(chatMessages)
                .set({ metadataJson: JSON.stringify({ ...prevMeta, reactions: filtered }) })
                .where(eq(chatMessages.id, targetMsg.id));
            } else {
              const nowIso = now.toISOString();
              const revokeFromMe = isWahaFromMe(payload?.after || payload);
              const rawPushName = String(
                payload?.after?.pushName ||
                  payload?.before?.pushName ||
                  payload?.pushName ||
                  payload?._data?.Info?.PushName ||
                  ''
              ).trim();
              const revokedByLabel = revokeFromMe
                ? targetMsg.senderName || 'WhatsApp'
                : rawPushName || targetMsg.senderName || 'Pengirim';
              await db
                .update(chatMessages)
                .set({
                  metadataJson: JSON.stringify({
                    ...prevMeta,
                    revoked: true,
                    revokedAt: nowIso,
                    revokedBy: revokedByLabel,
                    revokedBySender: !revokeFromMe,
                    revokeScope: 'EVERYONE',
                  }),
                })
                .where(eq(chatMessages.id, targetMsg.id));

              await db.insert(chatMessages).values({
                id: crypto.randomUUID(),
                companyId,
                conversationId: targetMsg.conversationId,
                contactId: targetMsg.contactId,
                direction: 'SYSTEM',
                messageType: 'ACTIVITY',
                channel: 'WHATSAPP',
                wahaSession: targetMsg.wahaSession || webhookSession || null,
                senderName: revokedByLabel,
                body: !revokeFromMe
                  ? `menarik pesan WhatsApp`
                  : `menarik pesan dari perangkat WhatsApp`,
                metadataJson: JSON.stringify({
                  kind: 'ACTIVITY',
                  action: 'MESSAGE_REVOKED',
                  actorName: revokedByLabel,
                  revokedBySender: !revokeFromMe,
                  targetMessageId: targetMsg.id,
                }),
                status: 'SYSTEM',
                ackStatus: 0,
                createdAt: now,
              });

              const latestMsgRows = await db
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(
                  and(
                    eq(chatMessages.conversationId, targetMsg.conversationId),
                    ne(chatMessages.messageType, 'ACTIVITY'),
                    ne(chatMessages.messageType, 'NOTE')
                  )
                )
                .orderBy(desc(chatMessages.createdAt))
                .limit(1);
              if (latestMsgRows[0]?.id === targetMsg.id) {
                await db
                  .update(conversations)
                  .set({
                    lastMessage: '🚫 Pesan ditarik oleh pengirim',
                    updatedAt: new Date(),
                  })
                  .where(eq(conversations.id, targetMsg.conversationId));
              }
            }

            liveEvents.emit('conversations:update', { conversationId: targetMsg.conversationId }, companyId);
            wahaService.recordWebhookEvent({
              receivedAt: now.toISOString(),
              event,
              session: webhookSession || null,
              from: payload?.from || null,
              outcome: 'PROCESSED',
              note: event === 'message.reaction' ? 'Reaksi pesan diperbarui' : 'Pesan ditandai ditarik',
            }, companyId);
            return reply.send({ success: true, message: `${event} processed` });
          }
        }
      }

      // 1d. WhatsApp Poll Votes (poll.vote / poll.vote.failed)
      if ((event === 'poll.vote' || event === 'poll.vote.failed') && payload) {
        const now = new Date();
        const voteInfo = extractWahaPollVoteEvent(event, payload);
        const inboundSession = webhookSession ? String(webhookSession).trim() : null;

        // 1. Try locating parent poll message stored in CRM
        let parentPollMsg: typeof chatMessages.$inferSelect | undefined;
        const pollMatchConds = [
          voteInfo.pollId ? eq(chatMessages.wahaMessageId, voteInfo.pollId) : null,
          voteInfo.pollStanzaId ? eq(chatMessages.wahaMessageId, voteInfo.pollStanzaId) : null,
          voteInfo.pollStanzaId ? like(chatMessages.wahaMessageId, `%_${voteInfo.pollStanzaId}`) : null,
        ].filter(Boolean) as any[];

        if (pollMatchConds.length > 0) {
          const candidates = await db
            .select()
            .from(chatMessages)
            .where(and(eq(chatMessages.companyId, companyId), or(...pollMatchConds)))
            .orderBy(desc(chatMessages.createdAt))
            .limit(10);
          parentPollMsg =
            (inboundSession
              ? candidates.find((m) => (m.wahaSession || '').trim() === inboundSession)
              : undefined) || candidates[0];
        }

        let convRow: typeof conversations.$inferSelect | undefined;
        let contact: typeof contacts.$inferSelect | undefined;

        if (parentPollMsg) {
          const joined = await db
            .select({ conv: conversations, contact: contacts })
            .from(conversations)
            .leftJoin(contacts, eq(conversations.contactId, contacts.id))
            .where(and(eq(conversations.id, parentPollMsg.conversationId), eq(conversations.companyId, companyId)))
            .limit(1);
          convRow = joined[0]?.conv;
          contact = joined[0]?.contact || undefined;
        }

        // 2. Fallback: locate/create contact + conversation when parent poll isn't in chat_messages (e.g. broadcast or direct phone poll)
        if (!convRow) {
          const fallbackChatJid = (voteInfo.chatJid || voteInfo.voterJid || '').trim();
          const lowerChatJid = fallbackChatJid.toLowerCase();
          const isIgnoredJid =
            !fallbackChatJid ||
            lowerChatJid === 'status@broadcast' ||
            lowerChatJid.endsWith('@broadcast') ||
            lowerChatJid.endsWith('@newsletter');

          if (isIgnoredJid) {
            wahaService.recordWebhookEvent({
              receivedAt: now.toISOString(),
              event,
              session: inboundSession,
              from: fallbackChatJid || null,
              outcome: 'IGNORED',
              note: 'Suara polling tanpa chat/percakapan target yang valid',
            }, companyId);
            return reply.send({ success: true, message: `${event} ignored (no conversation target)` });
          }

          const isGroupFallback = lowerChatJid.endsWith('@g.us');
          if (isGroupFallback) {
            const grpIdRows = await db
              .select()
              .from(contactIdentities)
              .where(
                and(
                  eq(contactIdentities.companyId, companyId),
                  eq(contactIdentities.channel, 'WHATSAPP'),
                  eq(contactIdentities.externalId, fallbackChatJid)
                )
              )
              .limit(1);
            if (grpIdRows[0]) {
              const byId = await db
                .select()
                .from(contacts)
                .where(and(eq(contacts.id, grpIdRows[0].contactId), eq(contacts.companyId, companyId)))
                .limit(1);
              contact = byId[0];
            }
            if (!contact) {
              const withinQuota = await licenseService.canAddContacts(1, companyId);
              if (withinQuota) {
                const grpInfo = await wahaService
                  .getGroupInfo(fallbackChatJid, inboundSession || undefined)
                  .catch(() => null);
                const grpName = grpInfo?.subject || `Grup WhatsApp ${fromWahaChatId(fallbackChatJid).slice(-6)}`;
                const [insertedGrp] = await db
                  .insert(contacts)
                  .values({
                    id: crypto.randomUUID(),
                    companyId,
                    namaLengkap: grpName,
                    nomorWhatsapp: null,
                    kategori: 'Grup WhatsApp',
                    tags: 'Grup WhatsApp,Non-Penilaian',
                    excludeFromMetrics: true,
                    excludeReason: 'Grup WhatsApp',
                    createdAt: now,
                    updatedAt: now,
                  })
                  .returning();
                contact = insertedGrp;
                contact = await claimGroupIdentity({
                  companyId,
                  groupJid: fallbackChatJid,
                  contact,
                  name: grpName,
                  now,
                });
              }
            }
          } else {
            const isLidChat = lowerChatJid.endsWith('@lid');
            let targetPhone =
              voteInfo.voterPhone ||
              (!isLidChat ? normalizePhoneNumber(fromWahaChatId(fallbackChatJid)) : null) ||
              null;
            if (!targetPhone && isLidChat && inboundSession) {
              targetPhone = await wahaService.resolveLidToPhone(inboundSession, fallbackChatJid).catch(() => null);
            }
            if (targetPhone) {
              const variants = Array.from(
                new Set([targetPhone, `+${targetPhone}`, targetPhone.startsWith('62') ? `0${targetPhone.slice(2)}` : ''].filter(Boolean))
              );
              const existingContacts = await db
                .select()
                .from(contacts)
                .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                .limit(1);
              contact = existingContacts[0];
            }
            if (!contact && isLidChat) {
              const lidRows = await db
                .select()
                .from(contactIdentities)
                .where(
                  and(
                    eq(contactIdentities.companyId, companyId),
                    eq(contactIdentities.channel, 'WHATSAPP'),
                    eq(contactIdentities.externalId, fallbackChatJid)
                  )
                )
                .limit(1);
              if (lidRows[0]) {
                const byId = await db
                  .select()
                  .from(contacts)
                  .where(and(eq(contacts.id, lidRows[0].contactId), eq(contacts.companyId, companyId)))
                  .limit(1);
                contact = byId[0];
              }
            }
            if (!contact) {
              const withinQuota = await licenseService.canAddContacts(1, companyId);
              if (withinQuota) {
                const suffix = targetPhone ? targetPhone.slice(-4) : fallbackChatJid.split('@')[0].slice(-4);
                const [inserted] = await db
                  .insert(contacts)
                  .values({
                    id: crypto.randomUUID(),
                    companyId,
                    namaLengkap: voteInfo.voterName || `Kontak ${suffix}`,
                    nomorWhatsapp: targetPhone || null,
                    tags: 'Inbound Lead',
                    createdAt: now,
                    updatedAt: now,
                  })
                  .returning();
                contact = inserted;
              }
            }
          }

          if (contact) {
            const normalizedInboundSession = inboundSession ? inboundSession.trim() : null;
            const convList = await db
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
            convRow =
              (normalizedInboundSession
                ? convList.find((c) => c.wahaSession === normalizedInboundSession) || convList.find((c) => !c.wahaSession)
                : convList[0]) || undefined;
            if (!convRow) {
              const isLidChat = lowerChatJid.endsWith('@lid');
              try {
                const [createdConv] = await db
                  .insert(conversations)
                  .values({
                    id: crypto.randomUUID(),
                    companyId,
                    contactId: contact.id,
                    channel: 'WHATSAPP',
                    externalThreadId: isGroupFallback ? fallbackChatJid : isLidChat ? fallbackChatJid : null,
                    contextTitle: isGroupFallback ? contact.namaLengkap : null,
                    wahaSession: normalizedInboundSession,
                    pushName: !isGroupFallback && !voteInfo.fromMe ? voteInfo.voterName : contact.namaLengkap,
                    isGroup: isGroupFallback,
                    excludeFromMetrics: Boolean(isGroupFallback || contact.excludeFromMetrics),
                    excludeReason: isGroupFallback ? 'Grup WhatsApp' : contact.excludeReason || null,
                    status: 'OPEN',
                    sessionStartedAt: now,
                    unreadCount: 0,
                    createdAt: now,
                    updatedAt: now,
                  })
                  .returning();
                convRow = createdConv;
              } catch (convInsErr: any) {
                if (!isPgUniqueViolation(convInsErr)) throw convInsErr;
                const retryList = await db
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
                convRow =
                  (normalizedInboundSession
                    ? retryList.find((c) => c.wahaSession === normalizedInboundSession) || retryList[0]
                    : retryList[0]) || undefined;
                if (!convRow) throw convInsErr;
              }
            }
          }
        }

        if (convRow) {
          const isGroupConv = Boolean(
            convRow.isGroup ||
              convRow.externalThreadId?.toLowerCase().endsWith('@g.us') ||
              voteInfo.chatJid?.toLowerCase().endsWith('@g.us')
          );

          let resolvedVoterPhone = voteInfo.voterPhone;
          if (!resolvedVoterPhone && voteInfo.voterJid?.toLowerCase().endsWith('@lid') && inboundSession) {
            resolvedVoterPhone = await wahaService
              .resolveLidToPhone(inboundSession, voteInfo.voterJid)
              .catch(() => null);
          }
          if (!resolvedVoterPhone && !isGroupConv && !voteInfo.fromMe && contact?.nomorWhatsapp) {
            resolvedVoterPhone = normalizePhoneNumber(contact.nomorWhatsapp) || contact.nomorWhatsapp;
          }

          let voterContactName: string | null = null;
          if (isGroupConv && resolvedVoterPhone) {
            const pVars = Array.from(
              new Set([
                resolvedVoterPhone,
                `+${resolvedVoterPhone}`,
                resolvedVoterPhone.startsWith('62') ? `0${resolvedVoterPhone.slice(2)}` : '',
              ].filter(Boolean))
            );
            const matchedVoter = await db
              .select({ namaLengkap: contacts.namaLengkap })
              .from(contacts)
              .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, pVars)))
              .limit(1);
            voterContactName = matchedVoter[0]?.namaLengkap || null;
          } else if (!isGroupConv && !voteInfo.fromMe && contact?.namaLengkap) {
            voterContactName = contact.namaLengkap;
          }

          const resolvedVoterName = voteInfo.fromMe
            ? voteInfo.voterName || 'Tim CS'
            : pickBestContactDisplayName(
                voterContactName,
                voteInfo.voterName || (!isGroupConv ? convRow.pushName : null),
                resolvedVoterPhone
              ) || 'Pelanggan';

          const voterId = voteInfo.fromMe
            ? 'me'
            : resolvedVoterPhone || voteInfo.voterJid || contact?.id || 'customer';

          let prevPollMeta: Record<string, any> = {};
          if (parentPollMsg?.metadataJson) {
            try {
              prevPollMeta = JSON.parse(parentPollMsg.metadataJson);
            } catch {
              prevPollMeta = {};
            }
          }

          const effectiveQuestion =
            prevPollMeta?.poll?.question || voteInfo.pollQuestion || null;
          const effectiveOptions: string[] =
            Array.isArray(prevPollMeta?.poll?.options) && prevPollMeta.poll.options.length > 0
              ? prevPollMeta.poll.options
              : voteInfo.pollOptions;

          if (parentPollMsg) {
            const updatedParentMeta = upsertPollVoteInMetadata(
              prevPollMeta,
              {
                voterId,
                voterName: resolvedVoterName,
                voterPhone: resolvedVoterPhone,
                selectedOptions: voteInfo.selectedOptions,
                updatedAt: voteInfo.timestamp.toISOString(),
                fromMe: voteInfo.fromMe,
                voteFailed: voteInfo.voteFailed,
              },
              {
                question: effectiveQuestion,
                options: effectiveOptions,
                multipleAnswers: voteInfo.multipleAnswers,
              }
            );
            await db
              .update(chatMessages)
              .set({ metadataJson: JSON.stringify(updatedParentMeta) })
              .where(eq(chatMessages.id, parentPollMsg.id));
          }

          const voteBody = voteInfo.voteFailed
            ? '[Respon Polling] Pelanggan memberikan suara polling (gagal didekripsi oleh WAHA)'
            : voteInfo.selectedOptions.length > 0
            ? `[Respon Polling] Memilih: ${voteInfo.selectedOptions.join(', ')}`
            : '[Respon Polling] Membatalkan pilihan polling';

          const voteMetadata = {
            kind: 'POLL_VOTE',
            pollVote: {
              pollMessageId: parentPollMsg?.id || null,
              pollWahaMessageId: voteInfo.pollId || parentPollMsg?.wahaMessageId || null,
              question: effectiveQuestion,
              options: effectiveOptions,
              selectedOptions: voteInfo.selectedOptions,
              voterId,
              voterName: resolvedVoterName,
              voterPhone: resolvedVoterPhone,
              voteFailed: voteInfo.voteFailed,
            },
          };

          const existingVoteRows = voteInfo.voteId
            ? await db
                .select()
                .from(chatMessages)
                .where(
                  and(
                    eq(chatMessages.companyId, companyId),
                    eq(chatMessages.conversationId, convRow.id),
                    eq(chatMessages.wahaMessageId, voteInfo.voteId)
                  )
                )
                .limit(1)
            : [];

          let shouldTouchConversation = false;
          if (existingVoteRows[0]) {
            const ex = existingVoteRows[0];
            if (ex.body === '[Suara polling diterima]' || !ex.metadataJson) {
              await db
                .update(chatMessages)
                .set({
                  messageType: 'POLL',
                  body: voteBody,
                  metadataJson: JSON.stringify(voteMetadata),
                  replyToMessageId: ex.replyToMessageId || parentPollMsg?.id || null,
                  replyToBody:
                    ex.replyToBody ||
                    (effectiveQuestion ? `[Polling] ${effectiveQuestion.slice(0, 140)}` : null),
                  replyToSender:
                    ex.replyToSender ||
                    (parentPollMsg
                      ? parentPollMsg.direction === 'OUTBOUND'
                        ? parentPollMsg.senderName || 'Tim CS'
                        : contact?.namaLengkap || 'Pelanggan'
                      : null),
                })
                .where(eq(chatMessages.id, ex.id));
              shouldTouchConversation = !voteInfo.fromMe;
            }
          } else if (!voteInfo.fromMe || !parentPollMsg) {
            await db.insert(chatMessages).values({
              id: crypto.randomUUID(),
              companyId,
              conversationId: convRow.id,
              contactId: contact?.id || convRow.contactId,
              direction: voteInfo.fromMe ? 'OUTBOUND' : 'INBOUND',
              messageType: 'POLL',
              channel: 'WHATSAPP',
              wahaSession: inboundSession || convRow.wahaSession || null,
              senderJid: voteInfo.voterJid,
              senderPhone: resolvedVoterPhone,
              senderName: resolvedVoterName,
              body: voteBody,
              metadataJson: JSON.stringify(voteMetadata),
              replyToMessageId: parentPollMsg?.id || null,
              replyToBody: effectiveQuestion ? `[Polling] ${effectiveQuestion.slice(0, 140)}` : null,
              replyToSender: parentPollMsg
                ? parentPollMsg.direction === 'OUTBOUND'
                  ? parentPollMsg.senderName || 'Tim CS'
                  : contact?.namaLengkap || 'Pelanggan'
                : null,
              wahaMessageId: voteInfo.voteId,
              status: voteInfo.fromMe ? 'SENT' : 'DELIVERED',
              ackStatus: voteInfo.fromMe ? 1 : 2,
              sentAt: voteInfo.fromMe ? now : null,
              createdAt: now,
            }).onConflictDoNothing();
            shouldTouchConversation = true;
          }

          if (shouldTouchConversation) {
            const previewText = isGroupConv
              ? `${resolvedVoterName}: ${voteBody}`
              : voteBody;
            const isReopeningFromResolved = !voteInfo.fromMe && convRow.status === 'RESOLVED';
            await db
              .update(conversations)
              .set({
                wahaSession: inboundSession || convRow.wahaSession,
                status: isReopeningFromResolved ? 'OPEN' : convRow.status,
                sessionStartedAt: isReopeningFromResolved
                  ? now
                  : convRow.sessionStartedAt || convRow.firstInboundAt || convRow.createdAt,
                resolvedAt: isReopeningFromResolved ? null : convRow.resolvedAt,
                firstInboundAt: voteInfo.fromMe ? convRow.firstInboundAt : convRow.firstInboundAt || now,
                lastInboundAt: voteInfo.fromMe ? convRow.lastInboundAt : now,
                lastMessage: previewText,
                lastMessageAt: now,
                unreadCount: voteInfo.fromMe ? convRow.unreadCount : sql`${conversations.unreadCount} + 1`,
                updatedAt: now,
              })
              .where(eq(conversations.id, convRow.id));
          }

          liveEvents.emit('conversations:update', { conversationId: convRow.id }, companyId);
          liveEvents.emit('tracking:update', { conversationId: convRow.id }, companyId);
          wahaService.recordWebhookEvent({
            receivedAt: now.toISOString(),
            event,
            session: inboundSession,
            from: resolvedVoterPhone || voteInfo.voterJid || voteInfo.chatJid || null,
            outcome: 'PROCESSED',
            note: voteInfo.voteFailed
              ? 'Respon polling diterima tetapi gagal didekripsi WAHA'
              : voteInfo.selectedOptions.length > 0
              ? `Respon polling diterima: ${voteInfo.selectedOptions.join(', ')}`
              : 'Pelanggan membatalkan pilihan polling',
          }, companyId);
          return reply.send({ success: true, message: `${event} processed` });
        }
      }

      // 1e. Label Updates from WhatsApp (label.chat.added / label.chat.deleted)
      if ((event === 'label.chat.added' || event === 'label.chat.deleted') && payload) {
        const rawChatId = String(payload?.chatId || payload?.chat_id || payload?.id || '').trim();
        const labelName = String(payload?.label?.name || payload?.name || '').trim();
        if (rawChatId) {
          const cleanPhone = rawChatId.replace(/\D/g, '');
          const convRows = await db
            .select({ conv: conversations, contact: contacts })
            .from(conversations)
            .leftJoin(contacts, eq(conversations.contactId, contacts.id))
            .where(
              and(
                eq(conversations.companyId, companyId),
                or(
                  eq(conversations.externalThreadId, rawChatId),
                  cleanPhone ? eq(contacts.nomorWhatsapp, cleanPhone) : sql`false`
                )
              )
            )
            .limit(1);
          const row = convRows[0];
          if (row?.conv) {
            const currentLabels = (row.conv.labels || '')
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean);
            let updatedLabels: string[];
            if (event === 'label.chat.added') {
              if (labelName && !currentLabels.some((l) => l.toLowerCase() === labelName.toLowerCase())) {
                updatedLabels = [...currentLabels, labelName];
              } else {
                updatedLabels = currentLabels;
              }
            } else {
              updatedLabels = labelName
                ? currentLabels.filter((l) => l.toLowerCase() !== labelName.toLowerCase())
                : currentLabels;
            }
            const nextLabelsStr = updatedLabels.length > 0 ? updatedLabels.join(', ') : null;
            if (nextLabelsStr !== row.conv.labels) {
              await db
                .update(conversations)
                .set({ labels: nextLabelsStr, updatedAt: new Date() })
                .where(eq(conversations.id, row.conv.id));
              liveEvents.emit('conversations:update', { conversationId: row.conv.id }, companyId);
            }
          }
        }
        return reply.send({ success: true, message: `${event} processed` });
      }

      // 2. Incoming & Direct Outgoing Messages (message / message.any)
      const isInboundMessageEvent = event === 'message' || event === 'message.any';
      const isFromMe = isWahaFromMe(payload);
      const rawTarget = resolveInboundWahaTargetJid(payload, req.body?.me, isFromMe);

      const rawFrom = rawTarget;
      const rawChatId = String(payload?.chatId || rawFrom).trim();
      const lowerFrom = rawFrom.toLowerCase();
      const lowerChat = rawChatId.toLowerCase();
      const isBroadcastOrNewsletter =
        !rawFrom ||
        lowerFrom === 'status@broadcast' ||
        lowerChat === 'status@broadcast' ||
        lowerFrom.endsWith('@broadcast') ||
        lowerChat.endsWith('@broadcast') ||
        lowerFrom.endsWith('@newsletter') ||
        lowerChat.endsWith('@newsletter');
      const isGroupChat =
        !isBroadcastOrNewsletter && (lowerFrom.endsWith('@g.us') || lowerChat.endsWith('@g.us'));
      const groupJid = isGroupChat
        ? (lowerFrom.endsWith('@g.us') ? rawFrom : rawChatId)
        : null;
      const isPersonalChat = !isBroadcastOrNewsletter && !isGroupChat && isPersonalWahaJid(rawFrom);

      if (isInboundMessageEvent && payload) {
        const now = new Date();
        if (!isPersonalChat && !isGroupChat) {
          wahaService.recordWebhookEvent({
            receivedAt: now.toISOString(),
            event,
            session: webhookSession || null,
            from: rawFrom || null,
            outcome: 'IGNORED',
            note: 'Bukan chat personal atau grup WA',
          }, companyId);
          return reply.send({ success: true, message: 'Webhook ignored (unsupported JID)' });
        }

        const inboundSession = webhookSession ? String(webhookSession).trim() : null;
        const { exactIds, stanzaIds } = extractWahaMessageIds(payload);
        const msgId = exactIds[0] || null;
        const webhookLockKey = buildWahaInboundLockKey(companyId, inboundSession, payload, rawFrom);

        return await withWebhookKeyLock(webhookLockKey, async () => {
        // Dedup across exact IDs and WA stanza IDs (e.g. @lid vs @c.us duplicates), scoped by wahaSession
        const dedupIds = Array.from(new Set([...exactIds, ...stanzaIds]));
        if (dedupIds.length > 0) {
          const idMatchConditions = [
            inArray(chatMessages.wahaMessageId, dedupIds),
            ...stanzaIds.flatMap((stanza) => {
              const escaped = stanza.replace(/[\\%_]/g, '\\$&');
              return [
                like(chatMessages.wahaMessageId, `%_${escaped}`),
                like(chatMessages.wahaMessageId, `%_${escaped}_%`),
              ];
            }),
          ];
          const dedupConditions = inboundSession
            ? and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.wahaSession, inboundSession),
                or(...idMatchConditions)
              )
            : and(eq(chatMessages.companyId, companyId), or(...idMatchConditions));

          const dupMsg = await db
            .select({
              id: chatMessages.id,
              conversationId: chatMessages.conversationId,
              senderName: chatMessages.senderName,
              senderPhone: chatMessages.senderPhone,
              senderJid: chatMessages.senderJid,
              mediaUrl: chatMessages.mediaUrl,
              mediaType: chatMessages.mediaType,
              body: chatMessages.body,
            })
            .from(chatMessages)
            .where(dedupConditions)
            .limit(1);
          if (dupMsg[0]) {
            const snap = extractWahaInboundSenderSnapshot(payload, rawFrom, isGroupChat, isFromMe);
            const enrichSet: Record<string, any> = {};
            if (!dupMsg[0].senderName && snap.senderName) enrichSet.senderName = snap.senderName;
            if (!dupMsg[0].senderPhone && snap.senderPhone) enrichSet.senderPhone = snap.senderPhone;
            if (!dupMsg[0].senderJid && snap.senderJid) enrichSet.senderJid = snap.senderJid;
            if (!dupMsg[0].mediaUrl || !dupMsg[0].mediaType) {
              const dupMediaMeta = extractInboundWahaMediaMeta(payload);
              if (dupMediaMeta.hasMedia) {
                if (!dupMsg[0].mediaType && dupMediaMeta.mediaType) {
                  enrichSet.mediaType = dupMediaMeta.mediaType;
                }
                if (!dupMsg[0].mediaUrl) {
                  let resolvedDupMediaUrl: string | null = dupMediaMeta.rawMediaUrl;
                  const dupMediaMetadata = {
                    source: isFromMe ? ('OUTBOUND' as const) : ('INBOUND' as const),
                    companyId,
                    conversationId: dupMsg[0].conversationId,
                    senderName: snap.senderName || undefined,
                    senderPhone: snap.senderPhone || undefined,
                    channel: 'WHATSAPP',
                    label: inboundSession ? `WA • ${inboundSession}` : 'WhatsApp',
                  };
                  if (dupMediaMeta.inlineBase64) {
                    try {
                      const saved = await saveBase64MediaFile({
                        base64: dupMediaMeta.inlineBase64,
                        mimeType: dupMediaMeta.mimetype || undefined,
                        fileName: dupMediaMeta.mediaName || undefined,
                        maxBytes: 25 * 1024 * 1024,
                        metadata: dupMediaMetadata,
                      });
                      resolvedDupMediaUrl = saved.relativeUrl;
                    } catch {
                      // keep fallback
                    }
                  } else if (dupMediaMeta.rawMediaUrl) {
                    try {
                      const downloaded = await wahaService.downloadMedia(dupMediaMeta.rawMediaUrl);
                      const saved = await saveMediaBufferFile({
                        buffer: downloaded.buffer,
                        mimeType: dupMediaMeta.mimetype || downloaded.contentType,
                        fileName: dupMediaMeta.mediaName || downloaded.filename,
                        maxBytes: 25 * 1024 * 1024,
                        metadata: dupMediaMetadata,
                      });
                      resolvedDupMediaUrl = saved.relativeUrl;
                    } catch {
                      // keep rawMediaUrl fallback
                    }
                  }
                  if (resolvedDupMediaUrl) {
                    enrichSet.mediaUrl = resolvedDupMediaUrl;
                  }
                }
                if (dupMsg[0].body === '[Media]') {
                  const dupText = extractInboundWahaText(payload).trim();
                  const fallbackLabel = dupMediaMeta.isSticker
                    ? '[Stiker]'
                    : dupMediaMeta.mediaType === 'image'
                    ? '[Gambar]'
                    : dupMediaMeta.mediaType === 'video'
                    ? '[Video]'
                    : dupMediaMeta.mediaType === 'audio'
                    ? '[Audio]'
                    : dupMediaMeta.mediaType === 'document'
                    ? dupMediaMeta.mediaName
                      ? `[Dokumen: ${dupMediaMeta.mediaName}]`
                      : '[Dokumen]'
                    : '[Lampiran Media]';
                  enrichSet.body = dupText || fallbackLabel;
                }
              }
            }
            if (Object.keys(enrichSet).length > 0) {
              await db
                .update(chatMessages)
                .set(enrichSet)
                .where(eq(chatMessages.id, dupMsg[0].id))
                .catch(() => {});
              liveEvents.emit('conversations:update', { conversationId: dupMsg[0].conversationId }, companyId);
            }
            wahaService.recordWebhookEvent({
              receivedAt: now.toISOString(),
              event,
              session: inboundSession,
              from: rawFrom,
              outcome: 'DEDUP',
              note: isFromMe ? 'Pesan keluar WA (fromMe) sudah dicatat sebelumnya' : 'Pesan duplikat diabaikan',
            }, companyId);
            return reply.send({ success: true, deduplicated: true, message: 'Duplicate webhook ignored' });
          }
        }

        const mediaMeta = extractInboundWahaMediaMeta(payload);
        let mediaUrl: string | null = mediaMeta.rawMediaUrl;
        const mediaType = mediaMeta.mediaType;
        const mediaName = mediaMeta.mediaName;
        const hasMedia = mediaMeta.hasMedia;
        const rawText = extractInboundWahaText(payload);
        const richData = extractInboundWahaRichData(payload, mediaMeta, rawText);

        // Handle inline reactionMessage delivered on standard message / message.any channel
        if (richData.reaction) {
          const cleanTarget = richData.reaction.targetMessageId;
          const stanzaPart = cleanTarget.includes('_') ? cleanTarget.split('_').pop() || cleanTarget : cleanTarget;
          const targetMsgs = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                or(
                  eq(chatMessages.wahaMessageId, cleanTarget),
                  eq(chatMessages.wahaMessageId, stanzaPart),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}`),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}_%`)
                )
              )
            )
            .limit(10);
          const scopedTarget = pickSessionScopedMessage(targetMsgs, webhookSession);
          if (scopedTarget) {
            const targetMsg = scopedTarget;
            let prevMeta: Record<string, any> = {};
            if (targetMsg.metadataJson) {
              try {
                prevMeta = JSON.parse(targetMsg.metadataJson);
              } catch {
                prevMeta = {};
              }
            }
            const actor = String(payload?.participant || payload?.from || 'contact').trim();
            const actorName = String(payload?._data?.notifyName || payload?._data?.Info?.PushName || '').trim() || undefined;
            const prevList: Array<any> = Array.isArray(prevMeta.reactions) ? prevMeta.reactions : [];
            const filtered = upsertReactionInList(prevList, {
              emoji: richData.reaction.emoji,
              actor,
              actorName: isFromMe ? undefined : actorName,
              isOutbound: isFromMe,
            });
            await db
              .update(chatMessages)
              .set({ metadataJson: JSON.stringify({ ...prevMeta, reactions: filtered }) })
              .where(eq(chatMessages.id, targetMsg.id));
            liveEvents.emit('conversations:update', { conversationId: targetMsg.conversationId }, companyId);
          }
          wahaService.recordWebhookEvent({
            receivedAt: now.toISOString(),
            event,
            session: inboundSession,
            from: rawFrom,
            outcome: 'PROCESSED',
            note: 'Reaksi pesan diperbarui',
          }, companyId);
          return reply.send({ success: true, message: 'Inline reaction processed' });
        }

        // Handle inline message edit protocolMessage (type 14 / MESSAGE_EDIT) delivered on message / message.any
        if (richData.editedTarget) {
          const cleanTarget = richData.editedTarget.targetMessageId;
          const newBody = richData.editedTarget.newBody;
          const stanzaPart = cleanTarget.includes('_') ? cleanTarget.split('_').pop() || cleanTarget : cleanTarget;
          const targetMsgs = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                or(
                  eq(chatMessages.wahaMessageId, cleanTarget),
                  eq(chatMessages.wahaMessageId, stanzaPart),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}`),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}_%`)
                )
              )
            )
            .limit(10);
          const scopedTarget = pickSessionScopedMessage(targetMsgs, webhookSession);
          if (scopedTarget) {
            let prevMeta: Record<string, any> = {};
            if (scopedTarget.metadataJson) {
              try {
                prevMeta = JSON.parse(scopedTarget.metadataJson);
              } catch {
                prevMeta = {};
              }
            }
            const nowIso = now.toISOString();
            const rawPushName = String(
              payload?.pushName || payload?._data?.notifyName || payload?._data?.Info?.PushName || ''
            ).trim();
            const editedByLabel = isFromMe
              ? scopedTarget.senderName || 'WhatsApp'
              : rawPushName || scopedTarget.senderName || 'Pengirim';
            const prevHistory: Array<{ body: string; editedAt: string; editedBy?: string }> = Array.isArray(
              prevMeta.editHistory
            )
              ? prevMeta.editHistory
              : [];
            const nextHistory =
              scopedTarget.body !== newBody
                ? [...prevHistory, { body: scopedTarget.body, editedAt: nowIso, editedBy: editedByLabel }].slice(-10)
                : prevHistory;

            await db
              .update(chatMessages)
              .set({
                body: newBody,
                metadataJson: JSON.stringify({
                  ...prevMeta,
                  edited: true,
                  editedAt: nowIso,
                  editedBy: editedByLabel,
                  editedBySender: !isFromMe,
                  editHistory: nextHistory,
                }),
              })
              .where(eq(chatMessages.id, scopedTarget.id));

            const latestMsgRows = await db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.conversationId, scopedTarget.conversationId),
                  ne(chatMessages.messageType, 'ACTIVITY'),
                  ne(chatMessages.messageType, 'NOTE')
                )
              )
              .orderBy(desc(chatMessages.createdAt))
              .limit(1);
            if (latestMsgRows[0]?.id === scopedTarget.id) {
              await db
                .update(conversations)
                .set({
                  lastMessage: newBody,
                  updatedAt: now,
                })
                .where(eq(conversations.id, scopedTarget.conversationId));
            }
            liveEvents.emit('conversations:update', { conversationId: scopedTarget.conversationId }, companyId);
          }
          return reply.send({ success: true, message: 'Inline message edit processed' });
        }

        // Handle inline message revocation protocolMessage delivered on message.any
        if (richData.revokedTargetId) {
          const cleanTarget = richData.revokedTargetId;
          const stanzaPart = cleanTarget.includes('_') ? cleanTarget.split('_').pop() || cleanTarget : cleanTarget;
          const targetMsgs = await db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                or(
                  eq(chatMessages.wahaMessageId, cleanTarget),
                  eq(chatMessages.wahaMessageId, stanzaPart),
                  like(chatMessages.wahaMessageId, `%_${stanzaPart}`)
                )
              )
            )
            .limit(10);
          const scopedTarget = pickSessionScopedMessage(targetMsgs, webhookSession);
          if (scopedTarget) {
            const targetMsg = scopedTarget;
            let prevMeta: Record<string, any> = {};
            if (targetMsg.metadataJson) {
              try {
                prevMeta = JSON.parse(targetMsg.metadataJson);
              } catch {
                prevMeta = {};
              }
            }
            const nowIso = new Date().toISOString();
            const rawPushName = String(
              payload?.pushName || payload?._data?.notifyName || payload?._data?.Info?.PushName || ''
            ).trim();
            const revokedByLabel = isFromMe
              ? targetMsg.senderName || 'WhatsApp'
              : rawPushName || targetMsg.senderName || 'Pengirim';
            await db
              .update(chatMessages)
              .set({
                metadataJson: JSON.stringify({
                  ...prevMeta,
                  revoked: true,
                  revokedAt: nowIso,
                  revokedBy: revokedByLabel,
                  revokedBySender: !isFromMe,
                  revokeScope: 'EVERYONE',
                }),
              })
              .where(eq(chatMessages.id, targetMsg.id));

            await db.insert(chatMessages).values({
              id: crypto.randomUUID(),
              companyId,
              conversationId: targetMsg.conversationId,
              contactId: targetMsg.contactId,
              direction: 'SYSTEM',
              messageType: 'ACTIVITY',
              channel: 'WHATSAPP',
              wahaSession: targetMsg.wahaSession || webhookSession || null,
              senderName: revokedByLabel,
              body: !isFromMe
                ? `menarik pesan WhatsApp`
                : `menarik pesan dari perangkat WhatsApp`,
              metadataJson: JSON.stringify({
                kind: 'ACTIVITY',
                action: 'MESSAGE_REVOKED',
                actorName: revokedByLabel,
                revokedBySender: !isFromMe,
                targetMessageId: targetMsg.id,
              }),
              status: 'SYSTEM',
              ackStatus: 0,
              createdAt: now,
            });

            const latestMsgRows = await db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.conversationId, targetMsg.conversationId),
                  ne(chatMessages.messageType, 'ACTIVITY'),
                  ne(chatMessages.messageType, 'NOTE')
                )
              )
              .orderBy(desc(chatMessages.createdAt))
              .limit(1);
            if (latestMsgRows[0]?.id === targetMsg.id) {
              await db
                .update(conversations)
                .set({
                  lastMessage: '🚫 Pesan ditarik oleh pengirim',
                  updatedAt: new Date(),
                })
                .where(eq(conversations.id, targetMsg.conversationId));
            }
            liveEvents.emit('conversations:update', { conversationId: targetMsg.conversationId }, companyId);
          }
          return reply.send({ success: true, message: 'Message revocation processed' });
        }

        // Download & persist inbound WAHA media locally so files never disappear when WAHA purges /api/files/
        if (hasMedia) {
          const inboundMediaMeta = {
            channel: 'WHATSAPP',
            sessionName: webhookSession || undefined,
            senderName:
              String(payload?._data?.notifyName || payload?._data?.Info?.PushName || '').trim() ||
              undefined,
            senderPhone: rawFrom ? String(rawFrom).replace(/\D/g, '') : undefined,
            source: isFromMe ? ('OUTBOUND' as const) : ('INBOUND' as const),
            originalFileName: mediaName || undefined,
            label: webhookSession ? `WA • ${webhookSession}` : 'WhatsApp',
          };

          if (mediaMeta.inlineBase64) {
            try {
              const saved = await saveBase64MediaFile({
                base64: mediaMeta.inlineBase64,
                mimeType: mediaMeta.mimetype || undefined,
                fileName: mediaName || undefined,
                maxBytes: 25 * 1024 * 1024,
                metadata: inboundMediaMeta,
              });
              mediaUrl = saved.relativeUrl;
            } catch (err: any) {
              console.warn('[WAHA Webhook] Gagal menyimpan base64 media masuk:', err?.message);
            }
          } else if (mediaMeta.rawMediaUrl) {
            try {
              const downloaded = await wahaService.downloadMedia(mediaMeta.rawMediaUrl);
              const saved = await saveMediaBufferFile({
                buffer: downloaded.buffer,
                mimeType: mediaMeta.mimetype || downloaded.contentType,
                fileName: mediaName || downloaded.filename,
                maxBytes: 25 * 1024 * 1024,
                metadata: inboundMediaMeta,
              });
              mediaUrl = saved.relativeUrl;
            } catch (err: any) {
              console.warn(
                '[WAHA Webhook] Gagal mengunduh media masuk ke disk, fallback ke proxy:',
                err?.message
              );
            }
          }
        }

        const mediaFallbackLabel = mediaMeta.isSticker
          ? '[Stiker]'
          : mediaType === 'image'
          ? '[Gambar]'
          : mediaType === 'video'
          ? '[Video]'
          : mediaType === 'audio'
          ? '[Audio]'
          : mediaType === 'document'
          ? mediaName
            ? `[Dokumen: ${mediaName}]`
            : '[Dokumen]'
          : '[Lampiran Media]';
        const body = richData.body || (hasMedia ? mediaFallbackLabel : '');

        const ctxInfo = extractWahaContextInfo(payload);
        const quoteInfo = extractWahaQuoteInfo(payload);
        const quotedWahaId = quoteInfo.quotedWahaId;
        const quotedRawBody = quoteInfo.quotedRawBody;

        const { mentions: inboundMentions, mentionHints } = extractInboundWahaMentions(payload, ctxInfo);
        if (inboundMentions.length > 0 || Object.keys(mentionHints).length > 0) {
          richData.metadata = {
            ...(richData.metadata || {}),
            ...(inboundMentions.length > 0 ? { mentions: inboundMentions } : {}),
            ...(Object.keys(mentionHints).length > 0 ? { mentionHints } : {}),
          };
        }
        const isRevokedShellPayload =
          payload?.type === 'revoked' ||
          payload?._data?.subtype === 'revoke' ||
          payload?._data?.Info?.Type === 'revoked';
        if (isRevokedShellPayload) {
          richData.metadata = {
            ...(richData.metadata || {}),
            revoked: true,
            revokedAt: now.toISOString(),
            revokedBySender: !isFromMe,
            revokeScope: 'EVERYONE',
          };
        }

        if (!body && !hasMedia && !richData.metadata) {
          wahaService.recordWebhookEvent({
            receivedAt: now.toISOString(),
            event,
            session: inboundSession,
            from: rawFrom,
            outcome: 'IGNORED',
            note: 'Event tanpa isi pesan atau media',
          }, companyId);
          return reply.send({ success: true, message: 'Webhook ignored (empty message body)' });
        }

        const notifyName = String(
          payload.notifyName ||
          payload._data?.notifyName ||
          payload._data?.Info?.PushName ||
          payload._data?.pushName ||
          ''
        ).trim();

        let contact: typeof contacts.$inferSelect | undefined;
        let isLidSource = false;
        let fromPhone: string | null = null;
        let resolvedGroupSubject: string | null = null;
        let groupSenderJid: string | null = null;
        let groupSenderPhone: string | null = null;
        let groupSenderName: string | null = null;

        if (isGroupChat && groupJid) {
          // Resolve group subject and find/create Group record in CRM
          const payloadGroupName = String(
            payload.chatName ||
              payload._data?.Info?.GroupName ||
              payload._data?.groupName ||
              payload.group?.subject ||
              payload._data?.chat?.name ||
              ''
          ).trim();
          resolvedGroupSubject = payloadGroupName || null;

          const groupIdRows = await db
            .select()
            .from(contactIdentities)
            .where(
              and(
                eq(contactIdentities.companyId, companyId),
                eq(contactIdentities.channel, 'WHATSAPP'),
                eq(contactIdentities.externalId, groupJid)
              )
            )
            .limit(1);

          if (groupIdRows[0]) {
            const byId = await db
              .select()
              .from(contacts)
              .where(and(eq(contacts.id, groupIdRows[0].contactId), eq(contacts.companyId, companyId)))
              .limit(1);
            contact = byId[0];
          }

          const hasFallbackGroupName = !contact || /^Grup (WhatsApp|\d+)/i.test(contact.namaLengkap);
          if (!resolvedGroupSubject && hasFallbackGroupName) {
            const grpInfo = await wahaService
              .getGroupInfo(groupJid, inboundSession || undefined)
              .catch(() => null);
            if (grpInfo?.subject) {
              resolvedGroupSubject = grpInfo.subject;
            }
          }

          const effectiveGroupName =
            resolvedGroupSubject ||
            contact?.namaLengkap ||
            `Grup WhatsApp ${fromWahaChatId(groupJid).slice(-6)}`;

          if (!contact) {
            const withinQuota = await licenseService.canAddContacts(1, companyId);
            if (!withinQuota) {
              return reply.send({ success: true, ignored: true, reason: 'contact_quota_exceeded' });
            }
            const [insertedGrp] = await db
              .insert(contacts)
              .values({
                id: crypto.randomUUID(),
                companyId,
                namaLengkap: effectiveGroupName,
                nomorWhatsapp: null,
                kategori: 'Grup WhatsApp',
                tags: 'Grup WhatsApp,Non-Penilaian',
                excludeFromMetrics: true,
                excludeReason: 'Grup WhatsApp',
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            contact = insertedGrp;
            contact = await claimGroupIdentity({
              companyId,
              groupJid,
              contact,
              name: effectiveGroupName,
              now,
            });
          } else if (
            resolvedGroupSubject &&
            resolvedGroupSubject !== contact.namaLengkap &&
            /^Grup (WhatsApp|\d+)/i.test(contact.namaLengkap)
          ) {
            await db
              .update(contacts)
              .set({ namaLengkap: resolvedGroupSubject, updatedAt: now })
              .where(eq(contacts.id, contact.id))
              .catch(() => {});
            contact = { ...contact, namaLengkap: resolvedGroupSubject };
          }

          // Extract group message sender participant details
          const extractedParticipant = extractGroupParticipant(payload);
          groupSenderJid = extractedParticipant.participantJid;
          groupSenderPhone = extractedParticipant.participantPhone;
          if (!groupSenderPhone && groupSenderJid?.toLowerCase().endsWith('@lid')) {
            groupSenderPhone = await wahaService
              .resolveLidToPhone(inboundSession, groupSenderJid)
              .catch(() => null);
          }

          let matchedMemberName: string | null = null;
          if (groupSenderPhone) {
            const pVariants = Array.from(
              new Set([
                groupSenderPhone,
                `+${groupSenderPhone}`,
                groupSenderPhone.startsWith('62') ? `0${groupSenderPhone.slice(2)}` : '',
              ].filter(Boolean))
            );
            const matchedMember = await db
              .select({ namaLengkap: contacts.namaLengkap })
              .from(contacts)
              .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, pVariants)))
              .limit(1);
            matchedMemberName = matchedMember[0]?.namaLengkap || null;
          }
          groupSenderName =
            notifyName ||
            matchedMemberName ||
            (groupSenderPhone ? `+${groupSenderPhone}` : groupSenderJid ? fromWahaChatId(groupSenderJid) : null);
        } else {
          isLidSource = lowerFrom.endsWith('@lid');
          fromPhone = isPhoneWahaJid(rawFrom)
            ? normalizePhoneNumber(fromWahaChatId(rawFrom))
            : extractPhoneCandidatesFromWahaPayload(payload, isFromMe)[0] || null;
          if (!fromPhone && isLidSource) {
            fromPhone = await wahaService.resolveLidToPhone(inboundSession, rawFrom);
          }

          // Find contact by normalized phone OR WAHA @lid contact identity within tenant company
          if (fromPhone) {
            const phoneVariants = Array.from(
              new Set([
                fromPhone,
                `+${fromPhone}`,
                fromPhone.startsWith('62') ? `0${fromPhone.slice(2)}` : '',
              ].filter(Boolean))
            );
            const contactList = await db
              .select()
              .from(contacts)
              .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, phoneVariants)));
            contact = contactList[0];
          }

          if (!contact && isLidSource) {
            const identityRows = await db
              .select()
              .from(contactIdentities)
              .where(
                and(
                  eq(contactIdentities.companyId, companyId),
                  eq(contactIdentities.channel, 'WHATSAPP'),
                  eq(contactIdentities.externalId, rawFrom)
                )
              );
            if (identityRows[0]) {
              const byId = await db
                .select()
                .from(contacts)
                .where(and(eq(contacts.id, identityRows[0].contactId), eq(contacts.companyId, companyId)));
              contact = byId[0];
            }
            if (!contact) {
              const convRowsByLid = await db
                .select({ contactId: conversations.contactId })
                .from(conversations)
                .where(
                  and(
                    eq(conversations.companyId, companyId),
                    eq(conversations.channel, 'WHATSAPP'),
                    eq(conversations.externalThreadId, rawFrom)
                  )
                )
                .limit(1);
              if (convRowsByLid[0]?.contactId) {
                const byConv = await db
                  .select()
                  .from(contacts)
                  .where(and(eq(contacts.id, convRowsByLid[0].contactId), eq(contacts.companyId, companyId)));
                contact = byConv[0];
              }
            }
          }

          const inboundVerification = !isFromMe
            ? extractWahaVerification(payload?._data?.Info || payload?._data || payload)
            : { isVerified: false, verifiedName: null, verifiedLevel: null };

          if (!contact) {
            const withinQuota = await licenseService.canAddContacts(1, companyId);
            if (!withinQuota) {
              return reply.send({ success: true, ignored: true, reason: 'contact_quota_exceeded' });
            }
            const fallbackSuffix = fromPhone ? fromPhone.slice(-4) : rawFrom.split('@')[0].slice(-4);
            const contactName =
              inboundVerification.verifiedName ||
              (!isFromMe && notifyName) ||
              `Kontak ${fallbackSuffix}`;
            try {
              const insertedContacts = await db
                .insert(contacts)
                .values({
                  id: crypto.randomUUID(),
                  companyId,
                  namaLengkap: contactName,
                  nomorWhatsapp: fromPhone || null,
                  isVerified: inboundVerification.isVerified,
                  verifiedName: inboundVerification.verifiedName,
                  verifiedLevel: inboundVerification.verifiedLevel,
                  tags: 'Inbound Lead',
                  createdAt: now,
                  updatedAt: now,
                })
                .returning();
              contact = insertedContacts[0];
            } catch (insertErr: any) {
              if (fromPhone) {
                const retryList = await db
                  .select()
                  .from(contacts)
                  .where(and(eq(contacts.companyId, companyId), eq(contacts.nomorWhatsapp, fromPhone)));
                contact = retryList[0];
              }
              if (!contact) throw insertErr;
            }
          } else {
            const updates: Record<string, any> = {};
            if (fromPhone && !contact.nomorWhatsapp) {
              updates.nomorWhatsapp = fromPhone;
            }
            const preferredInboundName = inboundVerification.verifiedName || (!isFromMe ? notifyName : null);
            if (
              preferredInboundName &&
              !isGenericDisplayName(preferredInboundName) &&
              isGenericDisplayName(contact.namaLengkap)
            ) {
              updates.namaLengkap = preferredInboundName;
              contact.namaLengkap = preferredInboundName;
            }
            if (inboundVerification.isVerified && !contact.isVerified) {
              updates.isVerified = true;
              contact.isVerified = true;
            }
            if (inboundVerification.verifiedName && inboundVerification.verifiedName !== contact.verifiedName) {
              updates.verifiedName = inboundVerification.verifiedName;
              contact.verifiedName = inboundVerification.verifiedName;
            }
            if (inboundVerification.verifiedLevel && inboundVerification.verifiedLevel !== contact.verifiedLevel) {
              updates.verifiedLevel = inboundVerification.verifiedLevel;
              contact.verifiedLevel = inboundVerification.verifiedLevel;
            }
            if (Object.keys(updates).length > 0) {
              updates.updatedAt = now;
              await db
                .update(contacts)
                .set(updates)
                .where(eq(contacts.id, contact.id))
                .catch(() => {});
            }
          }

          if (isLidSource && contact) {
            await db
              .insert(contactIdentities)
              .values({
                id: crypto.randomUUID(),
                companyId,
                contactId: contact.id,
                channel: 'WHATSAPP',
                externalId: rawFrom,
                handle: fromPhone ? `+${fromPhone}` : notifyName || null,
                createdAt: now,
              })
              .onConflictDoNothing()
              .catch(() => {});
          }
        }

        const effectiveConversationPreview =
          isGroupChat && groupSenderName ? `${groupSenderName}: ${body}` : body;

        // Upsert WhatsApp Conversation separated per wahaSession while sharing the same master Contact
        const normalizedInboundSession = inboundSession ? inboundSession.trim() : null;
        const convList = await db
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

        let existingConv = normalizedInboundSession
          ? convList.find(
              (c) =>
                (c.wahaSession || '').trim().toLowerCase() ===
                normalizedInboundSession.toLowerCase()
            ) || convList.find((c) => !(c.wahaSession || '').trim())
          : convList[0];
        let convId!: string;

        const hasOtherAssessedSession = convList.some((c) => !c.isGroup && !c.excludeFromMetrics);
        const contactExcluded = Boolean(isGroupChat || (contact.excludeFromMetrics && !hasOtherAssessedSession));
        const contactExcludeReason = isGroupChat
          ? 'Grup WhatsApp'
          : contactExcluded
          ? (contact.excludeReason || 'Bukan Customer')
          : null;

        let createdConversation = false;
        if (!existingConv) {
          convId = crypto.randomUUID();
          try {
            await db.insert(conversations).values({
              id: convId,
              companyId,
              contactId: contact.id,
              channel: 'WHATSAPP',
              externalThreadId: isGroupChat ? groupJid : isLidSource ? rawFrom : null,
              contextTitle: isGroupChat ? (resolvedGroupSubject || contact.namaLengkap) : null,
              wahaSession: normalizedInboundSession,
              pushName: isGroupChat
                ? (resolvedGroupSubject || contact.namaLengkap)
                : (!isFromMe && notifyName ? notifyName : null),
              isGroup: isGroupChat,
              excludeFromMetrics: contactExcluded,
              excludeReason: contactExcludeReason,
              status: 'OPEN',
              lastMessage: effectiveConversationPreview,
              lastMessageAt: now,
              firstInboundAt: isFromMe ? null : now,
              firstResponseAt: isFromMe ? now : null,
              lastInboundAt: isFromMe ? null : now,
              sessionStartedAt: now,
              unreadCount: isFromMe ? 0 : 1,
              createdAt: now,
              updatedAt: now,
            });
            createdConversation = true;
          } catch (convInsErr: any) {
            if (!isPgUniqueViolation(convInsErr)) throw convInsErr;
            const retryConvList = await db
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
            existingConv =
              (normalizedInboundSession
                ? retryConvList.find(
                    (c) =>
                      (c.wahaSession || '').trim().toLowerCase() ===
                      normalizedInboundSession.toLowerCase()
                  ) || retryConvList[0]
                : retryConvList[0]) || undefined;
            if (!existingConv) throw convInsErr;
          }
        }
        if (!createdConversation && existingConv) {
          convId = existingConv.id;
        }
        const resolvedSenderJid = isGroupChat ? groupSenderJid : rawFrom || null;
        const resolvedSenderPhone = isGroupChat ? groupSenderPhone : fromPhone || null;
        const persistOutcome = await withWebhookKeyLock(`conv:${convId}`, async () => {
        if (!createdConversation && existingConv && hasMedia && mediaType && body.trim().length > 0 && !isRevokedShellPayload) {
          const recentCutoff = new Date(now.getTime() - 15_000);
          const recentMediaDups = await db
            .select({
              id: chatMessages.id,
              senderName: chatMessages.senderName,
              senderPhone: chatMessages.senderPhone,
              senderJid: chatMessages.senderJid,
              mediaUrl: chatMessages.mediaUrl,
            })
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.conversationId, convId),
                eq(chatMessages.direction, isFromMe ? 'OUTBOUND' : 'INBOUND'),
                eq(chatMessages.mediaType, mediaType),
                eq(chatMessages.body, body),
                gte(chatMessages.createdAt, recentCutoff)
              )
            )
            .limit(1);
          if (recentMediaDups[0]) {
            const snap = extractWahaInboundSenderSnapshot(payload, rawFrom, isGroupChat, isFromMe);
            const fallbackName = isGroupChat ? groupSenderName : snap.senderName || notifyName || null;
            const enrichSet: Record<string, any> = {};
            if (!recentMediaDups[0].senderName && fallbackName) enrichSet.senderName = fallbackName;
            if (!recentMediaDups[0].senderPhone && (resolvedSenderPhone || snap.senderPhone)) {
              enrichSet.senderPhone = resolvedSenderPhone || snap.senderPhone;
            }
            if (!recentMediaDups[0].senderJid && (resolvedSenderJid || snap.senderJid)) {
              enrichSet.senderJid = resolvedSenderJid || snap.senderJid;
            }
            if (!recentMediaDups[0].mediaUrl && mediaUrl) {
              enrichSet.mediaUrl = mediaUrl;
            }
            if (Object.keys(enrichSet).length > 0) {
              await db
                .update(chatMessages)
                .set(enrichSet)
                .where(eq(chatMessages.id, recentMediaDups[0].id))
                .catch(() => {});
              liveEvents.emit('conversations:update', { conversationId: convId }, companyId);
            }
            return 'DEDUP_MEDIA' as const;
          }
        }
        // Dedup recent outbound text messages (e.g. CRM sendTextMessage vs WAHA message.any fromMe race or group ID suffix mismatch)
        if (!createdConversation && existingConv && isFromMe && !hasMedia && body.trim().length > 0 && !isRevokedShellPayload) {
          const recentOutboundCutoff = new Date(now.getTime() - 15_000);
          const recentOutboundDups = await db
            .select({
              id: chatMessages.id,
              wahaMessageId: chatMessages.wahaMessageId,
            })
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.conversationId, convId),
                eq(chatMessages.direction, 'OUTBOUND'),
                eq(chatMessages.body, body),
                gte(chatMessages.createdAt, recentOutboundCutoff)
              )
            )
            .orderBy(desc(chatMessages.createdAt))
            .limit(1);
          if (recentOutboundDups[0]) {
            if (!recentOutboundDups[0].wahaMessageId && msgId) {
              await db
                .update(chatMessages)
                .set({ wahaMessageId: msgId })
                .where(eq(chatMessages.id, recentOutboundDups[0].id))
                .catch(() => {});
            }
            return 'DEDUP_OUTBOUND' as const;
          }
        }
        if (!createdConversation && existingConv) {
          const isReopeningFromResolved = existingConv.status === 'RESOLVED';
          await db
            .update(conversations)
            .set({
              wahaSession: normalizedInboundSession || existingConv.wahaSession,
              externalThreadId: isGroupChat
                ? groupJid
                : isLidSource
                ? rawFrom
                : existingConv.externalThreadId,
              contextTitle: isGroupChat
                ? (resolvedGroupSubject || existingConv.contextTitle || contact.namaLengkap)
                : existingConv.contextTitle,
              pushName: isGroupChat
                ? (resolvedGroupSubject || existingConv.pushName || contact.namaLengkap)
                : (!isFromMe && notifyName ? notifyName : existingConv.pushName),
              isGroup: isGroupChat || existingConv.isGroup,
              excludeFromMetrics: isGroupChat ? true : existingConv.excludeFromMetrics,
              excludeReason: isGroupChat
                ? (existingConv.excludeReason || 'Grup WhatsApp')
                : existingConv.excludeReason,
              status: isReopeningFromResolved ? 'OPEN' : existingConv.status,
              sessionStartedAt: isReopeningFromResolved
                ? now
                : existingConv.sessionStartedAt || existingConv.firstInboundAt || existingConv.createdAt,
              resolvedAt: isReopeningFromResolved ? null : existingConv.resolvedAt,
              firstInboundAt: isFromMe ? existingConv.firstInboundAt : (existingConv.firstInboundAt || now),
              firstResponseAt: isFromMe ? (existingConv.firstResponseAt || now) : existingConv.firstResponseAt,
              lastInboundAt: isFromMe ? existingConv.lastInboundAt : now,
              lastMessage: effectiveConversationPreview,
              lastMessageAt: now,
              unreadCount: isFromMe ? existingConv.unreadCount : sql`${conversations.unreadCount} + 1`,
              updatedAt: now,
            })
            .where(eq(conversations.id, convId));
        }

        // Resolve quoted local message reference if inbound reply quotes an existing message
        let replyToMessageId: string | null = null;
        let replyToBody: string | null = quotedRawBody ? String(quotedRawBody).slice(0, 160) : null;
        let replyToSender: string | null = null;
        if (quotedWahaId) {
          const rawQuotedStr = String(quotedWahaId).trim();
          const quotedStanza = rawQuotedStr.includes('_') ? rawQuotedStr.split('_').pop()! : rawQuotedStr;
          const quotedRows = await db
            .select({
              id: chatMessages.id,
              body: chatMessages.body,
              direction: chatMessages.direction,
              senderName: chatMessages.senderName,
              senderPhone: chatMessages.senderPhone,
              senderJid: chatMessages.senderJid,
            })
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.conversationId, convId),
                or(
                  eq(chatMessages.wahaMessageId, rawQuotedStr),
                  eq(chatMessages.wahaMessageId, quotedStanza),
                  like(chatMessages.wahaMessageId, `%_${quotedStanza}`)
                )
              )
            )
            .limit(1);

          const quotedPushName = quoteInfo.quotedPushName;
          const quotedParticipant = quoteInfo.quotedParticipant;

          const resolveContactNameByPhoneOrJid = async (
            rawJid?: string | null,
            rawPhone?: string | null
          ): Promise<{ name: string | null; phone: string | null }> => {
            let p: string | null = normalizePhoneNumber(rawPhone || '') || null;
            if (!p && rawJid && !rawJid.toLowerCase().endsWith('@lid')) {
              p = normalizePhoneNumber(rawJid.replace(/@.*$/, '')) || null;
            }
            if (!p && rawJid && rawJid.toLowerCase().endsWith('@lid') && inboundSession) {
              p = await wahaService
                .resolveLidToPhone(inboundSession, rawJid)
                .catch(() => null);
            }
            if (p) {
              const variants = Array.from(
                new Set([p, `+${p}`, p.startsWith('62') ? `0${p.slice(2)}` : ''].filter(Boolean))
              );
              const matched = await db
                .select({ namaLengkap: contacts.namaLengkap })
                .from(contacts)
                .where(and(eq(contacts.companyId, companyId), inArray(contacts.nomorWhatsapp, variants)))
                .limit(1);
              if (matched[0]?.namaLengkap) {
                return { name: matched[0].namaLengkap, phone: p };
              }
            }
            return { name: null, phone: p || null };
          };

          if (quotedRows[0]) {
            replyToMessageId = quotedRows[0].id;
            if (!replyToBody) replyToBody = quotedRows[0].body.slice(0, 160);
            if (quotedRows[0].direction === 'OUTBOUND') {
              replyToSender =
                pickBestContactDisplayName(
                  quotedRows[0].senderName,
                  quotedPushName,
                  quotedRows[0].senderPhone
                ) || 'Tim CS';
            } else if (!isGroupChat) {
              const convPush = !isFromMe && notifyName ? notifyName : existingConv?.pushName;
              replyToSender =
                pickBestContactDisplayName(
                  contact.namaLengkap,
                  convPush || quotedRows[0].senderName || quotedPushName,
                  fromPhone || quotedRows[0].senderPhone
                ) || 'Pelanggan';
            } else {
              const resolvedQuotedContact = await resolveContactNameByPhoneOrJid(
                quotedRows[0].senderJid || quotedParticipant,
                quotedRows[0].senderPhone
              );
              replyToSender =
                pickBestContactDisplayName(
                  resolvedQuotedContact.name,
                  quotedRows[0].senderName || quotedPushName,
                  resolvedQuotedContact.phone || quotedRows[0].senderPhone
                ) || 'Anggota Grup';
            }
          } else if (quoteInfo.quotedFromMe) {
            replyToSender = pickBestContactDisplayName(quotedPushName, null, null) || 'Tim CS';
          } else if (quotedParticipant) {
            const resolvedQuotedContact = await resolveContactNameByPhoneOrJid(quotedParticipant, null);
            replyToSender =
              pickBestContactDisplayName(
                resolvedQuotedContact.name,
                quotedPushName || (!isGroupChat && !isFromMe ? notifyName : existingConv?.pushName),
                resolvedQuotedContact.phone
              ) || (isGroupChat ? 'Anggota Grup' : contact.namaLengkap || 'Pelanggan');
          } else if (!isGroupChat) {
            const convPush = !isFromMe && notifyName ? notifyName : existingConv?.pushName;
            replyToSender =
              pickBestContactDisplayName(
                contact.namaLengkap,
                convPush || quotedPushName,
                fromPhone
              ) || 'Pelanggan';
          } else {
            replyToSender = quotedPushName || 'Anggota Grup';
          }
        }

        const outboundOrigin = isFromMe ? detectWahaOutboundOrigin(payload) : null;
        const effectiveMsgMeta =
          outboundOrigin || richData.metadata
            ? {
                ...(richData.metadata || {}),
                ...(outboundOrigin
                  ? {
                      sentVia: outboundOrigin.sentVia,
                      sentViaLabel: outboundOrigin.label,
                      sentDeviceType: outboundOrigin.deviceType,
                    }
                  : {}),
              }
            : null;

        // Create ChatMessage
        await db.insert(chatMessages).values({
          id: crypto.randomUUID(),
          companyId,
          conversationId: convId,
          contactId: contact.id,
          direction: isFromMe ? 'OUTBOUND' : 'INBOUND',
          messageType: richData.messageType,
          channel: 'WHATSAPP',
          wahaSession: inboundSession,
          senderJid: resolvedSenderJid,
          senderPhone: resolvedSenderPhone,
          senderName: isGroupChat
            ? groupSenderName
            : isFromMe
            ? outboundOrigin?.label || notifyName || 'WhatsApp HP / Web'
            : notifyName || null,
          body,
          mediaUrl,
          mediaType,
          mediaName: mediaMeta.isSticker && !mediaName ? 'sticker.webp' : mediaName,
          metadataJson: effectiveMsgMeta ? JSON.stringify(effectiveMsgMeta) : null,
          replyToMessageId,
          replyToBody,
          replyToSender,
          wahaMessageId: msgId,
          status: isFromMe ? 'SENT' : 'DELIVERED',
          ackStatus: isFromMe ? 1 : 2,
          sentAt: isFromMe ? now : null,
          createdAt: now,
        }).onConflictDoNothing();
        return 'INSERTED' as const;
        });

        if (persistOutcome === 'DEDUP_MEDIA' || persistOutcome === 'DEDUP_OUTBOUND') {
          wahaService.recordWebhookEvent({
            receivedAt: now.toISOString(),
            event,
            session: inboundSession,
            from: rawFrom,
            outcome: 'DEDUP',
            note:
              persistOutcome === 'DEDUP_OUTBOUND'
                ? 'Duplikat pesan keluar WA (fromMe) yang sudah dicatat CRM diabaikan'
                : 'Duplikat pesan media & caption yang sama diabaikan',
          }, companyId);
          return reply.send({ success: true, deduplicated: true, message: 'Duplicate webhook ignored' });
        }

        // Capture WhatsApp profile (name & photo) of the contact or group without delaying the webhook response
        const profileJid = isGroupChat
          ? groupJid
          : fromPhone
          ? `${fromPhone}@c.us`
          : rawFrom;
        if (profileJid) {
          void runWithCompany(companyId, () =>
            syncWhatsAppProfile({
              companyId,
              contactId: contact.id,
              jid: profileJid,
              session: inboundSession,
              isGroup: isGroupChat,
            })
          ).catch(() => {});
        }

        wahaService.recordWebhookEvent({
          receivedAt: now.toISOString(),
          event,
          session: inboundSession,
          from: isGroupChat ? (groupSenderPhone || groupJid || rawFrom) : (fromPhone || rawFrom),
          outcome: 'PROCESSED',
          statusCode: 200,
          payload: req.body,
          note: isFromMe
            ? 'Pesan keluar dari WA langsung (fromMe) dicatat ke inbox'
            : existingConv
            ? isGroupChat
              ? 'Pesan grup masuk ditambahkan ke inbox'
              : 'Pesan masuk ditambahkan ke inbox'
            : isGroupChat
            ? 'Percakapan grup WA baru dibuat (otomatis Non-Penilaian)'
            : 'Percakapan baru dibuat di inbox',
        }, companyId);

        liveEvents.emit('conversations:presence', {
          conversationId: convId,
          presence: 'paused',
          session: inboundSession || null,
          updatedAt: now.toISOString(),
        }, companyId);
        liveEvents.emit('conversations:update', { conversationId: convId }, companyId);
        liveEvents.emit('tracking:update', { conversationId: convId }, companyId);

        const convIsExcludedNow = existingConv ? Boolean(existingConv.excludeFromMetrics) : contactExcluded;
        if (body && !isFromMe) {
          void runWithCompany(companyId, () =>
            handleInboundAutomation({
              conversationId: convId,
              contact,
              assignedAgentId: existingConv?.assignedAgentId || null,
              inboundBody: body,
              isGroup: isGroupChat,
              isExcluded: convIsExcludedNow,
              externalThreadId: isLidSource
                ? rawFrom
                : existingConv?.externalThreadId || (isGroupChat ? rawFrom : null),
              sessionName: inboundSession || existingConv?.wahaSession || null,
              isNewConversation: createdConversation,
            })
          );
        }
        return reply.send({ success: true, message: 'Webhook processed' });
        });
      } else if (
        event &&
        event !== 'message.ack' &&
        event !== 'message.reaction' &&
        event !== 'message.revoked' &&
        event !== 'poll.vote' &&
        event !== 'poll.vote.failed' &&
        event !== 'session.status' &&
        event !== 'presence.update'
      ) {
        wahaService.recordWebhookEvent({
          receivedAt: new Date().toISOString(),
          event: String(event),
          session: webhookSession || null,
          from: rawFrom || null,
          outcome: 'IGNORED',
          note: `Event "${event}" diterima`,
        }, companyId);
      }

      return reply.send({ success: true, message: 'Webhook processed' });
    } catch (error: any) {
      wahaService.recordWebhookEvent({
        receivedAt: new Date().toISOString(),
        event: String(req.body?.event || 'unknown'),
        session: req.body?.session || null,
        from: req.body?.payload?.from || null,
        outcome: 'ERROR',
        statusCode: 500,
        payload: req.body,
        note: error.message,
      }, companyId);
      console.error('[WAHA Webhook] Error:', error.message);
      return reply.status(500).send({ success: false, error: error.message });
    }
    });
  });
}
