import crypto from 'crypto';
import axios from 'axios';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  channelAccounts,
  chatMessages,
  contactIdentities,
  contacts,
  conversations,
} from '../db/schema';
import { liveEvents } from './events.service';
import { handleInboundAutomation } from './automation.service';
import { licenseService } from './license.service';
import { createSignedMediaFetchUrl } from '../routes/media';
import { isMetaRateLimitError, noteMetaRateLimitHit, parseMetaMaxUsagePercent } from './omnichannelSync.service';

export function formatMetaGraphError(err: any, channel: string): string {
  const gErr = err?.response?.data?.error;
  if (isMetaRateLimitError(err)) {
    noteMetaRateLimitHit();
    const code = Number(gErr?.code || 4);
    const subcode = Number(gErr?.error_subcode || 0);
    const usagePct = parseMetaMaxUsagePercent(err?.response?.headers);
    const detailParts = [
      `Meta #${code}${subcode ? `/${subcode}` : ''}`,
      usagePct > 0 ? `usage ${usagePct}%` : '',
    ].filter(Boolean);
    return `Batas kuota aplikasi Meta API tercapai sementara (${detailParts.join(', ')}). Pastikan tidak ada instance CRM lama yang masih polling, lalu coba lagi setelah kuota 1 jam Meta pulih.`;
  }
  if (!gErr) {
    return err?.response?.data?.description || err?.message || `Gagal mengirim pesan ${channel}`;
  }
  const code = Number(gErr.code || 0);
  const subcode = Number(gErr.error_subcode || 0);
  const rawMsg = String(gErr.error_user_msg || gErr.message || '').trim();
  const lower = rawMsg.toLowerCase();

  if (
    code === 10 ||
    subcode === 2534022 ||
    subcode === 2018278 ||
    lower.includes('outside of allowed window') ||
    lower.includes('24 hour') ||
    lower.includes('24-hour')
  ) {
    return `Tidak dapat mengirim pesan ${channel} di luar jendela 24 jam sejak pesan terakhir pelanggan.`;
  }
  if (code === 190) {
    return `Token akses ${channel} kedaluwarsa atau dicabut. Hubungkan ulang akun di Pengaturan -> Omnichannel.`;
  }
  if (code === 551 || lower.includes("isn't available") || lower.includes('cannot message')) {
    return `Penerima ${channel} tidak tersedia atau membatasi pesan masuk.`;
  }
  if (rawMsg) {
    return code ? `${rawMsg} (Meta #${code})` : rawMsg;
  }
  return `Meta Graph API error #${code || 'unknown'}`;
}

export async function upsertOutboundChannelEcho(params: {
  channel: OmnichannelType;
  channelAccountId: string;
  externalPeerId: string;
  peerName?: string | null;
  peerHandle?: string | null;
  externalMessageId?: string | null;
  externalThreadId?: string | null;
  body: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  createdAt?: Date | null;
}): Promise<{ conversationId: string; contactId: string; inserted: boolean }> {
  const {
    channel,
    channelAccountId,
    externalPeerId,
    peerName,
    peerHandle,
    externalMessageId,
    externalThreadId,
    body,
    mediaUrl,
    mediaType,
    createdAt,
  } = params;

  const now = createdAt instanceof Date && !Number.isNaN(createdAt.getTime()) ? createdAt : new Date();

  const [accountRow] = await db
    .select({ companyId: channelAccounts.companyId })
    .from(channelAccounts)
    .where(eq(channelAccounts.id, channelAccountId))
    .limit(1);
  const companyId: string = accountRow?.companyId ?? 'default';

  if (externalMessageId) {
    const dup = await db
      .select({ id: chatMessages.id, conversationId: chatMessages.conversationId, contactId: chatMessages.contactId })
      .from(chatMessages)
      .where(eq(chatMessages.externalMessageId, externalMessageId))
      .limit(1);
    if (dup[0]) {
      return { conversationId: dup[0].conversationId, contactId: dup[0].contactId, inserted: false };
    }
  }

  const [ident] = await db
    .select({ contactId: contactIdentities.contactId })
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.companyId, companyId),
        eq(contactIdentities.channel, channel),
        eq(contactIdentities.externalId, externalPeerId)
      )
    )
    .limit(1);

  let contactId = ident?.contactId;
  if (!contactId) {
    const withinQuota = await licenseService.canAddContacts(1, companyId);
    if (!withinQuota) {
      return { conversationId: '', contactId: '', inserted: false };
    }
    contactId = crypto.randomUUID();
    const displayName =
      (peerName || '').trim() ||
      (peerHandle ? `@${peerHandle.replace(/^@/, '')}` : '') ||
      `${channel} ${externalPeerId.slice(-6)}`;
    await db.insert(contacts).values({
      id: contactId,
      companyId,
      namaLengkap: displayName,
      namaPanggilan: peerHandle || peerName || null,
      tags: `Inbound ${channel}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(contactIdentities).values({
      id: crypto.randomUUID(),
      companyId,
      contactId,
      channel,
      externalId: externalPeerId,
      handle: peerHandle || null,
      createdAt: now,
    });
  }

  const [existingConv] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.companyId, companyId),
        eq(conversations.contactId, contactId),
        eq(conversations.channel, channel),
        eq(conversations.channelAccountId, channelAccountId)
      )
    )
    .limit(1);

  let convId = existingConv?.id;
  if (!convId) {
    convId = crypto.randomUUID();
    await db.insert(conversations).values({
      id: convId,
      companyId,
      contactId,
      channel,
      channelAccountId,
      externalThreadId: externalThreadId || null,
      pushName: peerName || peerHandle || null,
      status: 'OPEN',
      lastMessage: body,
      lastMessageAt: now,
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
    });
  } else if (!existingConv.lastMessageAt || now.getTime() >= new Date(existingConv.lastMessageAt).getTime()) {
    await db
      .update(conversations)
      .set({
        lastMessage: body,
        lastMessageAt: now,
        externalThreadId: externalThreadId || existingConv.externalThreadId,
        updatedAt: new Date(),
      })
      .where(eq(conversations.id, convId));
  }

  await db.insert(chatMessages).values({
    id: crypto.randomUUID(),
    companyId,
    conversationId: convId,
    contactId,
    direction: 'OUTBOUND',
    messageType: mediaUrl ? 'MEDIA' : 'TEXT',
    channel,
    externalMessageId: externalMessageId || null,
    body,
    mediaUrl: mediaUrl || null,
    mediaType: mediaType || null,
    status: 'DELIVERED',
    ackStatus: 2,
    createdAt: now,
  });

  liveEvents.emit('conversations:update', { conversationId: convId, channel, companyId });
  return { conversationId: convId, contactId, inserted: true };
}

export type OmnichannelType =
  | 'WHATSAPP'
  | 'WHATSAPP_CLOUD'
  | 'INSTAGRAM'
  | 'FACEBOOK'
  | 'THREADS'
  | 'TELEGRAM';

export async function upsertInboundChannelMessage(params: {
  channel: OmnichannelType;
  channelAccountId: string;
  externalSenderId: string;
  senderName?: string | null;
  senderHandle?: string | null;
  externalMessageId?: string | null;
  externalThreadId?: string | null;
  contextTitle?: string | null;
  body: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  createdAt?: Date | null;
  skipAutomation?: boolean;
}): Promise<{ conversationId: string; contactId: string }> {
  const {
    channel,
    channelAccountId,
    externalSenderId,
    senderName,
    senderHandle,
    externalMessageId,
    externalThreadId,
    contextTitle,
    body,
    mediaUrl,
    mediaType,
    createdAt,
    skipAutomation,
  } = params;

  const now = createdAt instanceof Date && !Number.isNaN(createdAt.getTime()) ? createdAt : new Date();

  // Resolve companyId from channelAccounts row
  const [accountRow] = await db
    .select({ companyId: channelAccounts.companyId })
    .from(channelAccounts)
    .where(eq(channelAccounts.id, channelAccountId))
    .limit(1);
  const companyId: string = accountRow?.companyId ?? 'default';

  // Deduplicate by externalMessageId if present
  if (externalMessageId) {
    const dup = await db
      .select({ id: chatMessages.id, conversationId: chatMessages.conversationId, contactId: chatMessages.contactId })
      .from(chatMessages)
      .where(eq(chatMessages.externalMessageId, externalMessageId));
    if (dup[0]) {
      return { conversationId: dup[0].conversationId, contactId: dup[0].contactId };
    }
  }

  // 1. Find or create contact via contact_identities (scoped to companyId)
  const identityRows = await db
    .select()
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.companyId, companyId),
        eq(contactIdentities.channel, channel),
        eq(contactIdentities.externalId, externalSenderId)
      )
    );

  let contactId = identityRows[0]?.contactId;

  if (!contactId && channel === 'WHATSAPP_CLOUD') {
    const cleanPhone = externalSenderId.replace(/\D/g, '');
    if (cleanPhone) {
      const byPhone = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.companyId, companyId), eq(contacts.nomorWhatsapp, cleanPhone)));
      if (byPhone[0]) {
        contactId = byPhone[0].id;
        await db.insert(contactIdentities).values({
          id: crypto.randomUUID(),
          companyId,
          contactId,
          channel,
          externalId: externalSenderId,
          handle: `+${cleanPhone}`,
          createdAt: now,
        });
      }
    }
  }

  if (!contactId) {
    const withinQuota = await licenseService.canAddContacts(1, companyId);
    if (!withinQuota) {
      return { conversationId: '', contactId: '' };
    }
    const displayName =
      (senderName || '').trim() ||
      (senderHandle ? `@${senderHandle.replace(/^@/, '')}` : '') ||
      `${channel} ${externalSenderId.slice(-6)}`;

    const cleanWaCloud =
      channel === 'WHATSAPP_CLOUD' ? externalSenderId.replace(/\D/g, '') || null : null;

    contactId = crypto.randomUUID();
    await db.insert(contacts).values({
      id: contactId,
      companyId,
      namaLengkap: displayName,
      namaPanggilan: senderHandle || senderName || null,
      nomorWhatsapp: cleanWaCloud,
      tags: `Inbound ${channel}`,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(contactIdentities).values({
      id: crypto.randomUUID(),
      companyId,
      contactId,
      channel,
      externalId: externalSenderId,
      handle: senderHandle || (cleanWaCloud ? `+${cleanWaCloud}` : null),
      createdAt: now,
    });
  }

  // 2. Find or create conversation for (companyId, contactId, channel, channelAccountId)
  const convRows = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.companyId, companyId),
        eq(conversations.contactId, contactId),
        eq(conversations.channel, channel),
        eq(conversations.channelAccountId, channelAccountId)
      )
    );

  const existing = convRows[0];
  let conversationId = existing?.id;
  const inboundPush = (senderName || senderHandle || '').trim() || null;

  const contactRows = await db
    .select({
      excludeFromMetrics: contacts.excludeFromMetrics,
      excludeReason: contacts.excludeReason,
    })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  const contactExcluded = Boolean(contactRows[0]?.excludeFromMetrics);
  const contactExcludeReason = contactExcluded
    ? (contactRows[0]?.excludeReason || 'Bukan Customer')
    : null;

  if (!conversationId) {
    conversationId = crypto.randomUUID();
    await db.insert(conversations).values({
      id: conversationId,
      companyId,
      contactId,
      channel,
      channelAccountId,
      externalThreadId: externalThreadId || null,
      contextTitle: contextTitle || null,
      pushName: inboundPush,
      excludeFromMetrics: contactExcluded,
      excludeReason: contactExcludeReason,
      status: 'OPEN',
      lastMessage: body,
      lastMessageAt: now,
      firstInboundAt: now,
      lastInboundAt: now,
      sessionStartedAt: now,
      unreadCount: 1,
      createdAt: now,
      updatedAt: now,
    });
  } else {
    const isReopeningFromResolved = existing.status === 'RESOLVED';
    await db
      .update(conversations)
      .set({
        externalThreadId: externalThreadId || existing.externalThreadId,
        contextTitle: contextTitle || existing.contextTitle,
        pushName: inboundPush || existing.pushName,
        excludeFromMetrics: contactExcluded ? true : existing.excludeFromMetrics,
        excludeReason: contactExcluded
          ? (contactExcludeReason || existing.excludeReason || 'Bukan Customer')
          : existing.excludeReason,
        status: isReopeningFromResolved ? 'OPEN' : existing.status,
        sessionStartedAt: isReopeningFromResolved
          ? now
          : existing.sessionStartedAt || existing.firstInboundAt || existing.createdAt,
        resolvedAt: isReopeningFromResolved ? null : existing.resolvedAt,
        ...(isReopeningFromResolved
          ? {
              assignedAgentId: null,
              assignedAgentName: null,
              escalatedAt: null,
              escalationReason: null,
              escalationSummary: null,
              firstResponseAt: null,
            }
          : {}),
        firstInboundAt: isReopeningFromResolved ? now : (existing.firstInboundAt || now),
        lastInboundAt: now,
        lastMessage: body,
        lastMessageAt: now,
        unreadCount: sql`${conversations.unreadCount} + 1`,
        updatedAt: now,
      })
      .where(eq(conversations.id, conversationId));
  }

  // 3. Insert chatMessage
  await db.insert(chatMessages).values({
    id: crypto.randomUUID(),
    companyId,
    conversationId,
    contactId,
    direction: 'INBOUND',
    messageType: mediaUrl ? 'MEDIA' : 'TEXT',
    channel,
    externalMessageId: externalMessageId || null,
    body,
    mediaUrl: mediaUrl || null,
    mediaType: mediaType || null,
    status: 'DELIVERED',
    ackStatus: 2,
    createdAt: now,
  });

  liveEvents.emit('conversations:update', { conversationId, channel, companyId });

  if (body && !skipAutomation) {
    const contactRows = await db.select().from(contacts).where(and(eq(contacts.companyId, companyId), eq(contacts.id, contactId)));
    const contactRecord = contactRows[0] || { id: contactId, namaLengkap: senderName || 'Pelanggan' };
    void handleInboundAutomation({
      conversationId,
      contact: contactRecord,
      assignedAgentId: existing?.assignedAgentId || null,
      inboundBody: body,
      channel,
      channelAccountId,
      externalThreadId: externalThreadId || existing?.externalThreadId || null,
      isNewConversation: !existing,
      companyId,
    });
  }

  return { conversationId, contactId };
}

export async function sendOutboundChannelMessage(params: {
  channel: OmnichannelType;
  channelAccountId?: string | null;
  contactId: string;
  externalThreadId?: string | null;
  text: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  publicBaseUrl?: string | null;
}): Promise<{ externalMessageId: string | null }> {
  const { channel, channelAccountId, contactId, externalThreadId, text, mediaUrl, mediaType, publicBaseUrl } = params;
  const cleanText = String(text || '').trim();
  const rawMediaUrl = String(mediaUrl || '').trim();
  const normalizedMediaType = String(mediaType || '').trim().toLowerCase();

  if (!channelAccountId) {
    throw new Error(`Akun channel ${channel} belum tertaut pada percakapan ini`);
  }

  const [account] = await db
    .select()
    .from(channelAccounts)
    .where(eq(channelAccounts.id, channelAccountId));

  if (!account || !account.isActive) {
    throw new Error(`Akun ${channel} tidak ditemukan atau sedang nonaktif`);
  }
  if (!account.accessToken) {
    throw new Error(`Access token untuk ${account.name} (${channel}) belum dikonfigurasi`);
  }

  const [identity] = await db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, contactId), eq(contactIdentities.channel, channel)));

  let targetExternalId = identity?.externalId || '';
  if (!targetExternalId && channel === 'WHATSAPP_CLOUD') {
    const [contactRow] = await db.select().from(contacts).where(eq(contacts.id, contactId));
    if (contactRow?.nomorWhatsapp) {
      targetExternalId = contactRow.nomorWhatsapp.replace(/\D/g, '');
    }
  }

  if (!targetExternalId) {
    throw new Error(`Identitas penerima untuk channel ${channel} tidak ditemukan`);
  }

  const resolvePublicMediaUrl = async (): Promise<string> => {
    if (!rawMediaUrl) return '';
    const signed = await createSignedMediaFetchUrl(rawMediaUrl, 900, undefined, publicBaseUrl);
    if (!/^https?:\/\//i.test(signed)) {
      throw new Error(
        `URL media publik tidak valid (${signed}). Pastikan PUBLIC_BASE_URL di server menggunakan domain HTTPS publik.`
      );
    }
    return signed;
  };

  if (channel === 'WHATSAPP_CLOUD') {
    try {
      const toPhone = targetExternalId.replace(/\D/g, '');
      const endpoint = `https://graph.facebook.com/v21.0/${account.accountId}/messages`;
      let payload: Record<string, any>;
      if (rawMediaUrl) {
        const publicUrl = await resolvePublicMediaUrl();
        const waType =
          normalizedMediaType === 'video'
            ? 'video'
            : normalizedMediaType === 'audio'
            ? 'audio'
            : normalizedMediaType === 'document'
            ? 'document'
            : 'image';
        payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toPhone,
          type: waType,
          [waType]: {
            link: publicUrl,
            ...(cleanText && waType !== 'audio' ? { caption: cleanText } : {}),
          },
        };
      } else {
        payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: toPhone,
          type: 'text',
          text: { body: cleanText },
        };
      }
      const res = await axios.post(endpoint, payload, {
        headers: { Authorization: `Bearer ${account.accessToken}` },
        timeout: 15_000,
      });
      const msgId = res.data?.messages?.[0]?.id ? String(res.data.messages[0].id) : null;
      return { externalMessageId: msgId };
    } catch (err: any) {
      throw new Error(formatMetaGraphError(err, 'WHATSAPP_CLOUD'));
    }
  }

  if (channel === 'TELEGRAM') {
    try {
      if (rawMediaUrl) {
        const publicUrl = await resolvePublicMediaUrl();
        const tgMethod =
          normalizedMediaType === 'video'
            ? 'sendVideo'
            : normalizedMediaType === 'audio'
            ? 'sendAudio'
            : normalizedMediaType === 'document'
            ? 'sendDocument'
            : 'sendPhoto';
        const fieldKey =
          tgMethod === 'sendVideo'
            ? 'video'
            : tgMethod === 'sendAudio'
            ? 'audio'
            : tgMethod === 'sendDocument'
            ? 'document'
            : 'photo';
        const res = await axios.post(
          `https://api.telegram.org/bot${account.accessToken}/${tgMethod}`,
          {
            chat_id: targetExternalId,
            [fieldKey]: publicUrl,
            ...(cleanText ? { caption: cleanText } : {}),
          },
          { timeout: 15_000 }
        );
        const msgId = res.data?.result?.message_id ? String(res.data.result.message_id) : null;
        return { externalMessageId: msgId };
      }
      const res = await axios.post(
        `https://api.telegram.org/bot${account.accessToken}/sendMessage`,
        {
          chat_id: targetExternalId,
          text: cleanText,
        },
        { timeout: 10_000 }
      );
      const msgId = res.data?.result?.message_id ? String(res.data.result.message_id) : null;
      return { externalMessageId: msgId };
    } catch (err: any) {
      throw new Error(err?.response?.data?.description || err?.message || 'Gagal mengirim pesan Telegram');
    }
  }

  if (channel === 'FACEBOOK' || channel === 'INSTAGRAM') {
    const isIgDirect =
      channel === 'INSTAGRAM' &&
      (account.accessToken.startsWith('IGA') || account.accessToken.startsWith('IGQ'));
    const endpoint =
      channel === 'INSTAGRAM' && isIgDirect
        ? `https://graph.instagram.com/v21.0/me/messages`
        : `https://graph.facebook.com/v21.0/${encodeURIComponent(account.accountId)}/messages`;

    const headers = {
      Authorization: `Bearer ${account.accessToken}`,
      'Content-Type': 'application/json',
    };

    try {
      let lastMessageId: string | null = null;

      if (rawMediaUrl) {
        const publicUrl = await resolvePublicMediaUrl();
        const isVideo = normalizedMediaType === 'video' || /\.(mp4|mov|webm)(\?|$)/i.test(rawMediaUrl);
        const isAudio = normalizedMediaType === 'audio' || /\.(mp3|m4a|ogg|wav|aac)(\?|$)/i.test(rawMediaUrl);
        const isDoc = normalizedMediaType === 'document' || /\.(pdf|docx?|xlsx?|pptx?|zip|rar|txt)(\?|$)/i.test(rawMediaUrl);

        if (channel === 'INSTAGRAM' && isDoc && !isVideo && !isAudio) {
          // Instagram DM Graph API does not support generic document attachments; send link text cleanly
          const docLine = cleanText ? `${cleanText}\n${publicUrl}` : publicUrl;
          const docRes = await axios.post(
            endpoint,
            { recipient: { id: targetExternalId }, message: { text: docLine } },
            { headers, timeout: 15_000 }
          );
          return { externalMessageId: docRes.data?.message_id || null };
        }

        const attachType = isVideo
          ? 'video'
          : isAudio
          ? 'audio'
          : isDoc && channel === 'FACEBOOK'
          ? 'file'
          : 'image';

        const mediaRes = await axios.post(
          endpoint,
          {
            recipient: { id: targetExternalId },
            message: {
              attachment: {
                type: attachType,
                payload: { url: publicUrl },
              },
            },
          },
          { headers, timeout: 20_000 }
        );
        lastMessageId = mediaRes.data?.message_id ? String(mediaRes.data.message_id) : null;

        // Instagram & Messenger require caption text to be sent as a separate follow-up message
        if (cleanText) {
          const textRes = await axios.post(
            endpoint,
            {
              recipient: { id: targetExternalId },
              message: { text: cleanText },
            },
            { headers, timeout: 12_000 }
          );
          if (textRes.data?.message_id) {
            lastMessageId = String(textRes.data.message_id);
          }
        }
        return { externalMessageId: lastMessageId };
      }

      const res = await axios.post(
        endpoint,
        {
          recipient: { id: targetExternalId },
          message: { text: cleanText },
        },
        { headers, timeout: 12_000 }
      );
      return { externalMessageId: res.data?.message_id ? String(res.data.message_id) : null };
    } catch (err: any) {
      throw new Error(formatMetaGraphError(err, channel));
    }
  }

  if (channel === 'THREADS') {
    try {
      // Two-step Threads Graph API reply
      const createRes = await axios.post(
        `https://graph.threads.net/v1.0/${account.accountId}/threads`,
        null,
        {
          params: {
            media_type: 'TEXT',
            text: cleanText,
            ...(externalThreadId ? { reply_to_id: externalThreadId } : {}),
            access_token: account.accessToken,
          },
          timeout: 10_000,
        }
      );
      const creationId = createRes.data?.id;
      if (!creationId) {
        throw new Error('Threads API tidak mengembalikan creation_id');
      }
      const pubRes = await axios.post(
        `https://graph.threads.net/v1.0/${account.accountId}/threads_publish`,
        null,
        {
          params: {
            creation_id: creationId,
            access_token: account.accessToken,
          },
          timeout: 10_000,
        }
      );
      return { externalMessageId: pubRes.data?.id || creationId };
    } catch (err: any) {
      throw new Error(formatMetaGraphError(err, 'THREADS'));
    }
  }

  throw new Error(`Channel ${channel} belum didukung untuk pengiriman keluar`);
}
