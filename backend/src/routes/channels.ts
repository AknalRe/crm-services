import crypto from 'crypto';
import axios from 'axios';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db';
import { channelAccounts, channelConnectLinks, companies, DEFAULT_COMPANY_ID, socialComments } from '../db/schema';
import { licenseService } from '../services/license.service';
import { getSystemSettingMap, runWithCompany, upsertSystemSetting } from '../services/tenantContext';
import { getRequestCompanyId, requirePermission } from './auth';
import { applyCommentAutomations } from './comments';
import {
  OmnichannelType,
  upsertInboundChannelMessage,
  upsertOutboundChannelEcho,
} from '../services/channel.service';
import { callService } from '../services/call.service';
import {
  getInstagramGraphBaseUrl,
  isMetaRateLimited,
  isMetaRateLimitError,
  noteMetaRateLimitHit,
  syncCompanyOmnichannelMessages,
} from '../services/omnichannelSync.service';

const senderProfileCache = new Map<string, { name: string | null; handle: string | null; expiresAt: number }>();

const ALLOWED_CHANNELS = new Set<OmnichannelType>([
  'WHATSAPP_CLOUD',
  'INSTAGRAM',
  'FACEBOOK',
  'THREADS',
  'TELEGRAM',
]);

function maskChannelAccount(row: typeof channelAccounts.$inferSelect) {
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    accountId: row.accountId,
    verifyToken: row.verifyToken,
    hasToken: Boolean(row.accessToken && row.accessToken.trim().length > 0),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export default async function channelsRouter(fastify: FastifyInstance) {
  // List configured channel accounts
  fastify.get(
    '/',
    { preHandler: requirePermission('settings', 'conversations') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const rows = await db
          .select()
          .from(channelAccounts)
          .where(eq(channelAccounts.companyId, companyId))
          .orderBy(asc(channelAccounts.channel), asc(channelAccounts.createdAt));
        return reply.send({ success: true, data: rows.map(maskChannelAccount) });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // Manual trigger to sync Instagram DMs, Facebook Messenger, and Threads replies into Inbox CRM
  fastify.post(
    '/sync',
    { preHandler: requirePermission('settings', 'conversations') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const data = await runWithCompany(companyId, () =>
          syncCompanyOmnichannelMessages(companyId, { manual: true })
        );
        return reply.send({ success: true, data });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // Create channel account
  fastify.post<{
    Body: {
      channel?: string;
      name?: string;
      accountId?: string;
      accessToken?: string;
      verifyToken?: string;
    };
  }>('/', { preHandler: requirePermission('settings.edit') }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      await licenseService.assertQuota('channels', 1, companyId);

      const channel = String(req.body?.channel || '').trim().toUpperCase() as OmnichannelType;
      if (!ALLOWED_CHANNELS.has(channel)) {
        return reply.status(400).send({
          success: false,
          error: 'Channel harus salah satu dari INSTAGRAM, FACEBOOK, THREADS, TELEGRAM, atau WHATSAPP_CLOUD',
        });
      }
      const name = String(req.body?.name || '').trim();
      const accountId = String(req.body?.accountId || '').trim();
      if (!name || !accountId) {
        return reply
          .status(400)
          .send({ success: false, error: 'Nama tampilan dan ID Akun / Page ID wajib diisi' });
      }
      const verifyToken =
        String(req.body?.verifyToken || '').trim() ||
        `reneo_${crypto.randomBytes(8).toString('hex')}`;
      const now = new Date();

      const [created] = await db
        .insert(channelAccounts)
        .values({
          id: crypto.randomUUID(),
          companyId,
          channel,
          name,
          accountId,
          accessToken: String(req.body?.accessToken || '').trim() || null,
          verifyToken,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return reply.status(201).send({ success: true, data: maskChannelAccount(created) });
    } catch (error: any) {
      return reply.status(error?.statusCode || 500).send({
        success: false,
        code: error?.code,
        feature: error?.feature,
        error: error.message,
      });
    }
  });

  // Update channel account
  fastify.patch<{
    Params: { id: string };
    Body: { name?: string; accountId?: string; accessToken?: string; isActive?: boolean };
  }>('/:id', { preHandler: requirePermission('settings.edit') }, async (req, reply) => {
    try {
      const companyId = getRequestCompanyId(req);
      await licenseService.assertFeature('omnichannel', undefined, companyId);
      const patch: Record<string, any> = { updatedAt: new Date() };
      if (req.body?.name !== undefined) patch.name = String(req.body.name).trim();
      if (req.body?.accountId !== undefined) patch.accountId = String(req.body.accountId).trim();
      if (req.body?.accessToken !== undefined && req.body.accessToken.trim() !== '') {
        patch.accessToken = req.body.accessToken.trim();
      }
      if (req.body?.isActive !== undefined) patch.isActive = Boolean(req.body.isActive);

      const [updated] = await db
        .update(channelAccounts)
        .set(patch)
        .where(and(eq(channelAccounts.id, req.params.id), eq(channelAccounts.companyId, companyId)))
        .returning();
      if (!updated) {
        return reply.status(404).send({ success: false, error: 'Akun channel tidak ditemukan' });
      }
      return reply.send({ success: true, data: maskChannelAccount(updated) });
    } catch (error: any) {
      return reply.status(error?.statusCode || 500).send({
        success: false,
        code: error?.code,
        feature: error?.feature,
        error: error.message,
      });
    }
  });

  // Delete channel account
  fastify.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('settings.edit') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const deleted = await db
          .delete(channelAccounts)
          .where(and(eq(channelAccounts.id, req.params.id), eq(channelAccounts.companyId, companyId)))
          .returning();
        if (!deleted[0]) {
          return reply.status(404).send({ success: false, error: 'Akun channel tidak ditemukan' });
        }
        return reply.send({ success: true });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // Meta Graph Webhook Verification (Facebook Messenger, Instagram, Threads)
  fastify.get<{
    Querystring: {
      'hub.mode'?: string;
      'hub.verify_token'?: string;
      'hub.challenge'?: string;
    };
  }>('/webhook/meta', async (req, reply) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token) {
      const sysMap = await getSystemSettingMap().catch(() => ({} as Record<string, string>));
      const effectiveVerifyToken =
        sysMap.meta_webhook_verify_token || config.meta.webhookVerifyToken || 'reneo_meta_verify_2026';
      if (effectiveVerifyToken && token === effectiveVerifyToken) {
        return reply.code(200).send(challenge || 'OK');
      }
      const accounts = await db.select().from(channelAccounts);
      const matched = accounts.find((a) => a.isActive && a.verifyToken === token);
      if (matched) {
        return reply.code(200).send(challenge || 'OK');
      }
    }
    return reply.code(403).send({ error: 'Verify token tidak cocok' });
  });

  // Meta Graph Webhook Inbound (Instagram DM, Facebook Messenger, Threads Replies/Mentions)
  fastify.post('/webhook/meta', async (req: FastifyRequest<{ Body: any }>, reply: FastifyReply) => {
    try {
      const body: any = req.body || {};
      const objectType = String(body.object || '').toLowerCase();
      const entries: any[] = Array.isArray(body.entry) ? body.entry : [];
      const allAccounts = await db.select().from(channelAccounts);

      for (const entry of entries) {
        if (objectType === 'whatsapp_business_account') {
          const changes: any[] = Array.isArray(entry.changes) ? entry.changes : [];
          for (const ch of changes) {
            const val = ch.value || {};
            const phoneNumberId = String(val.metadata?.phone_number_id || '');
            const waActive = allAccounts.filter(
              (a) => a.isActive && a.channel === 'WHATSAPP_CLOUD'
            );
            const waAccount =
              waActive.find((a) => a.accountId === phoneNumberId) ||
              (waActive.length === 1 ? waActive[0] : undefined);
            if (!waAccount) continue;

            // WhatsApp Business Calling API (connect / terminate / call_permission_reply)
            if (
              ch.field === 'calls' ||
              Array.isArray(val.calls) ||
              (Array.isArray(val.messages) &&
                val.messages.some((m: any) => Boolean(m?.interactive?.call_permission_reply)))
            ) {
              await runWithCompany(waAccount.companyId, () =>
                callService.handleMetaWebhookCalls({
                  companyId: waAccount.companyId,
                  channelAccount: waAccount,
                  value: val,
                })
              );
            }

            const waContacts: any[] = Array.isArray(val.contacts) ? val.contacts : [];
            const messages: any[] = Array.isArray(val.messages) ? val.messages : [];
            for (const msg of messages) {
              const senderId = String(msg.from || '');
              if (!senderId) continue;
              const profileName =
                waContacts.find((c) => c.wa_id === senderId)?.profile?.name || null;
              const msgBody =
                String(
                  msg.text?.body ||
                    msg.button?.text ||
                    msg.interactive?.button_reply?.title ||
                    msg.interactive?.list_reply?.title ||
                    ''
                ).trim() || (msg.type ? `[${String(msg.type).toUpperCase()}]` : '');
              if (!msgBody) continue;

              await runWithCompany(waAccount.companyId, () =>
                upsertInboundChannelMessage({
                  channel: 'WHATSAPP_CLOUD',
                  channelAccountId: waAccount.id,
                  externalSenderId: senderId,
                  senderName: profileName,
                  senderHandle: `+${senderId.replace(/\D/g, '')}`,
                  externalMessageId: msg.id || null,
                  body: msgBody,
                })
              );
            }

            // WhatsApp Business Coexistence echoes (messages sent from the WhatsApp Business mobile app)
            const echoes: any[] = Array.isArray(val.message_echoes) ? val.message_echoes : [];
            for (const echo of echoes) {
              const recipientId = String(echo.to || '').trim();
              if (!recipientId) continue;
              const echoBody =
                String(
                  echo.text?.body ||
                    echo.image?.caption ||
                    echo.video?.caption ||
                    echo.document?.caption ||
                    ''
                ).trim() || (echo.type ? `[${String(echo.type).toUpperCase()}]` : '');
              if (!echoBody) continue;

              await runWithCompany(waAccount.companyId, () =>
                upsertInboundChannelMessage({
                  channel: 'WHATSAPP_CLOUD',
                  channelAccountId: waAccount.id,
                  externalSenderId: recipientId,
                  senderHandle: `+${recipientId.replace(/\D/g, '')}`,
                  externalMessageId: echo.id || null,
                  body: `[WA Business HP] ${echoBody}`,
                  skipAutomation: true,
                })
              );
            }
          }
          continue;
        }

        const pageOrAccountId = String(entry.id || '');
        const channelGuess: OmnichannelType =
          objectType === 'instagram'
            ? 'INSTAGRAM'
            : objectType === 'threads'
            ? 'THREADS'
            : 'FACEBOOK';

        const channelAccountsActive = allAccounts.filter(
          (a) => a.isActive && a.channel === channelGuess
        );
        const account =
          channelAccountsActive.find((a) => a.accountId === pageOrAccountId) ||
          (channelAccountsActive.length === 1 ? channelAccountsActive[0] : undefined);

        if (!account) continue;

        // 1. Messenger / Instagram Messaging Events
        const messagingList: any[] = Array.isArray(entry.messaging) ? entry.messaging : [];
        for (const ev of messagingList) {
          const text = String(ev.message?.text || '').trim();
          const firstAttachment = Array.isArray(ev.message?.attachments)
            ? ev.message.attachments[0]
            : null;
          const mediaUrl = firstAttachment?.payload?.url || null;
          const mediaType = firstAttachment?.type || null;
          const storyUrl = ev.message?.reply_to?.story?.url || null;
          const displayBody =
            text ||
            (storyUrl ? '[Balasan Story Instagram]' : mediaType ? `[${String(mediaType).toUpperCase()}]` : '');
          if (!displayBody) continue;

          // Record outbound echoes sent directly from the Instagram/Messenger mobile app
          if (ev.message?.is_echo) {
            const peerId = String(ev.recipient?.id || '').trim();
            if (!peerId || peerId === account.accountId) continue;
            await runWithCompany(account.companyId, () =>
              upsertOutboundChannelEcho({
                channel: channelGuess,
                channelAccountId: account.id,
                externalPeerId: peerId,
                externalMessageId: ev.message?.mid || null,
                body: displayBody,
                mediaUrl,
                mediaType,
                createdAt: ev.timestamp ? new Date(Number(ev.timestamp)) : new Date(),
              })
            );
            continue;
          }

          const senderId = String(ev.sender?.id || '').trim();
          if (!senderId || senderId === account.accountId) continue;

          // Best-effort resolve sender display name / @username (cached 24h to preserve Meta API quota)
          let senderName: string | null = null;
          let senderHandle: string | null = null;
          const profileCacheKey = `${account.id}:${senderId}`;
          const cachedProfile = senderProfileCache.get(profileCacheKey);
          if (cachedProfile && cachedProfile.expiresAt > Date.now()) {
            senderName = cachedProfile.name;
            senderHandle = cachedProfile.handle;
          } else if (
            account.accessToken &&
            !isMetaRateLimited() &&
            (channelGuess === 'INSTAGRAM' || channelGuess === 'FACEBOOK')
          ) {
            try {
              const graphBase =
                channelGuess === 'INSTAGRAM'
                  ? getInstagramGraphBaseUrl(account.accessToken)
                  : 'https://graph.facebook.com/v21.0';
              const fields = channelGuess === 'INSTAGRAM' ? 'name,username' : 'name,first_name,last_name';
              const profRes = await axios.get(`${graphBase}/${encodeURIComponent(senderId)}`, {
                params: { fields, access_token: account.accessToken },
                timeout: 4_000,
              });
              senderHandle = String(profRes.data?.username || '').trim() || null;
              senderName =
                String(profRes.data?.name || '').trim() ||
                (senderHandle ? `@${senderHandle}` : null);
              senderProfileCache.set(profileCacheKey, {
                name: senderName,
                handle: senderHandle,
                expiresAt: Date.now() + 24 * 60 * 60 * 1000,
              });
            } catch (profErr: any) {
              if (isMetaRateLimitError(profErr)) {
                noteMetaRateLimitHit();
              } else {
                // Cache negative lookup briefly (1h) so restricted profiles aren't re-queried on every message
                senderProfileCache.set(profileCacheKey, {
                  name: null,
                  handle: null,
                  expiresAt: Date.now() + 60 * 60 * 1000,
                });
              }
            }
          }

          await runWithCompany(account.companyId, () =>
            upsertInboundChannelMessage({
              channel: channelGuess,
              channelAccountId: account.id,
              externalSenderId: senderId,
              senderName,
              senderHandle,
              externalMessageId: ev.message?.mid || null,
              contextTitle: storyUrl ? 'Balasan Story Instagram' : undefined,
              body: displayBody,
              mediaUrl: mediaUrl || storyUrl,
              mediaType: mediaType || (storyUrl ? 'image' : null),
              createdAt: ev.timestamp ? new Date(Number(ev.timestamp)) : new Date(),
            })
          );
        }

        // 2. Instagram / Facebook / Threads Comments & Mentions (changes array)
        const changes: any[] = Array.isArray(entry.changes) ? entry.changes : [];
        const selfHandleLower = account.name.replace(/^@/, '').trim().toLowerCase();
        for (const ch of changes) {
          const val = ch.value || {};
          const text = String(val.text || val.message || '').trim();
          const senderId = String(val.from?.id || val.user_id || '');
          const fromUsername = String(val.from?.username || val.username || '').trim();
          if (!text || !senderId || senderId === account.accountId) continue;
          if (fromUsername && selfHandleLower && fromUsername.toLowerCase() === selfHandleLower) continue;

          const extCommentId = String(val.id || val.comment_id || '');

          await runWithCompany(account.companyId, () =>
            upsertInboundChannelMessage({
              channel: channelGuess,
              channelAccountId: account.id,
              externalSenderId: senderId,
              senderName: val.from?.name || (fromUsername ? `@${fromUsername}` : null),
              senderHandle: fromUsername || null,
              externalMessageId: extCommentId || null,
              externalThreadId: val.id || val.media?.id || null,
              contextTitle: ch.field ? `Interaksi ${ch.field}` : undefined,
              body: text,
            })
          );

          if (
            objectType !== 'whatsapp_business_account' &&
            (ch.field === 'comments' || val.item === 'comment')
          ) {
            const existingComment = extCommentId
              ? (
                  await db
                    .select({ id: socialComments.id })
                    .from(socialComments)
                    .where(
                      and(
                        eq(socialComments.companyId, account.companyId),
                        eq(socialComments.channelAccountId, account.id),
                        eq(socialComments.externalCommentId, extCommentId)
                      )
                    )
                    .limit(1)
                )[0]
              : undefined;

            if (!existingComment) {
              const postId =
                String(val.media?.id || val.post_id || val.parent_id || '').trim() || null;
              const authorName = val.from?.name || fromUsername || 'Instagram User';
              const authorHandle = fromUsername ? `@${fromUsername.replace(/^@/, '')}` : null;
              const [insertedComment] = await db
                .insert(socialComments)
                .values({
                  id: crypto.randomUUID(),
                  companyId: account.companyId,
                  channel: channelGuess,
                  channelAccountId: account.id,
                  postId,
                  postCaption: null,
                  externalCommentId: extCommentId || `webhook-${crypto.randomUUID()}`,
                  authorName,
                  authorHandle,
                  content: text,
                  status: 'PENDING',
                  createdAt: new Date(),
                })
                .returning();

              if (insertedComment) {
                await applyCommentAutomations(account, insertedComment);
              }
            }
          }
        }
      }

      return reply.code(200).send({ status: 'ok' });
    } catch (error: any) {
      console.error('[Meta Webhook] Error:', error.message);
      return reply.code(200).send({ status: 'ok' });
    }
  });

  // Telegram Bot Webhook Inbound
  fastify.post<{ Params: { accountId: string }; Body: any }>(
    '/webhook/telegram/:accountId',
    async (req, reply) => {
      try {
        const [account] = await db
          .select()
          .from(channelAccounts)
          .where(eq(channelAccounts.id, req.params.accountId));

        if (!account || !account.isActive || account.channel !== 'TELEGRAM') {
          return reply.code(404).send({ success: false, error: 'Akun Telegram tidak aktif' });
        }

        const tgBody: any = req.body || {};
        const msg = tgBody?.message || tgBody?.edited_message;
        if (msg && msg.chat?.id) {
          const chatId = String(msg.chat.id);
          const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ');
          const senderHandle = msg.from?.username || null;
          const text = String(msg.text || msg.caption || '').trim();
          if (text) {
            await runWithCompany(account.companyId, () =>
              upsertInboundChannelMessage({
                channel: 'TELEGRAM',
                channelAccountId: account.id,
                externalSenderId: chatId,
                senderName: senderName || null,
                senderHandle,
                externalMessageId: msg.message_id ? `tg_${msg.message_id}` : null,
                body: text,
              })
            );
          }
        }
        return reply.send({ ok: true });
      } catch (error: any) {
        console.error('[Telegram Webhook] Error:', error.message);
        return reply.send({ ok: true });
      }
    }
  );

  // Connect Links (Shareable OAuth/Account Onboarding Links for Clients)
  fastify.get(
    '/connect-links',
    { preHandler: requirePermission('settings') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const rows = await db
          .select()
          .from(channelConnectLinks)
          .where(eq(channelConnectLinks.companyId, companyId))
          .orderBy(desc(channelConnectLinks.createdAt))
          .limit(20);
        return reply.send({ success: true, data: rows });
      } catch (error: any) {
        return reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  fastify.post<{ Body: { channel?: string; label?: string; expiresHours?: number } }>(
    '/connect-links',
    { preHandler: requirePermission('settings.edit') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        await licenseService.assertQuota('channels', 1, companyId);
        const rawChannel = String(req.body?.channel || '').trim().toUpperCase();
        if (!ALLOWED_CHANNELS.has(rawChannel as OmnichannelType) && rawChannel !== 'META') {
          return reply.status(400).send({
            success: false,
            error: 'Channel harus META, INSTAGRAM, FACEBOOK, THREADS, WHATSAPP_CLOUD, atau TELEGRAM',
          });
        }
        const channel = rawChannel;
        const hours = Math.max(1, Math.min(168, Number(req.body?.expiresHours) || 24));
        const now = new Date();
        const expiresAt = new Date(now.getTime() + hours * 3600 * 1000);
        const token = crypto.randomBytes(16).toString('hex');

        const [created] = await db
          .insert(channelConnectLinks)
          .values({
            id: crypto.randomUUID(),
            companyId,
            token,
            channel,
            label: String(req.body?.label || '').trim() || null,
            expiresAt,
            createdAt: now,
          })
          .returning();

        return reply.status(201).send({ success: true, data: created });
      } catch (error: any) {
        return reply.status(error?.statusCode || 500).send({
          success: false,
          code: error?.code,
          feature: error?.feature,
          error: error.message,
        });
      }
    }
  );

  // OAuth helpers (Reneo OAuth Broker + Direct Meta/Instagram Unified Login/Threads OAuth with DB & env fallback)
  const DEFAULT_RENEO_META_APP_ID = '2556815898055273';
  const DEFAULT_RENEO_INSTAGRAM_APP_ID = '';
  // Meta Unified Login (Instagram API - Login Terpadu, System User Token Never Expires)
  const DEFAULT_RENEO_INSTAGRAM_CONFIG_ID = '1125506166779553';
  const DEFAULT_RENEO_FACEBOOK_CONFIG_ID = '998969132941772';
  const DEFAULT_RENEO_WHATSAPP_CONFIG_ID = '28923665663996389';
  const DEFAULT_RENEO_THREADS_APP_ID = '1175210078400052';

  const resolveEffectiveOAuthCredentials = async () => {
    const sysMap = await getSystemSettingMap().catch(() => ({} as Record<string, string>));
    const metaAppId = (
      sysMap.meta_app_id ||
      process.env.META_APP_ID ||
      config.meta.appId ||
      DEFAULT_RENEO_META_APP_ID
    ).trim();
    const metaAppSecret = (
      sysMap.meta_app_secret ||
      process.env.META_APP_SECRET ||
      config.meta.appSecret ||
      ''
    ).trim();
    const instagramAppId = (
      sysMap.instagram_app_id ||
      process.env.INSTAGRAM_APP_ID ||
      config.meta.instagramAppId ||
      DEFAULT_RENEO_INSTAGRAM_APP_ID
    ).trim();
    const instagramAppSecret = (
      sysMap.instagram_app_secret ||
      process.env.INSTAGRAM_APP_SECRET ||
      config.meta.instagramAppSecret ||
      ''
    ).trim();
    const instagramConfigId = (
      sysMap.instagram_config_id ||
      process.env.INSTAGRAM_CONFIG_ID ||
      config.meta.instagramConfigId ||
      DEFAULT_RENEO_INSTAGRAM_CONFIG_ID
    ).trim();
    const facebookConfigId = (
      sysMap.facebook_config_id ||
      process.env.FACEBOOK_CONFIG_ID ||
      config.meta.facebookConfigId ||
      DEFAULT_RENEO_FACEBOOK_CONFIG_ID
    ).trim();
    const whatsappConfigId = (
      sysMap.whatsapp_config_id ||
      process.env.WHATSAPP_CONFIG_ID ||
      config.meta.whatsappConfigId ||
      DEFAULT_RENEO_WHATSAPP_CONFIG_ID
    ).trim();
    const threadsAppId = (sysMap.threads_app_id || config.meta.threadsAppId || DEFAULT_RENEO_THREADS_APP_ID).trim();
    const threadsAppSecret = (sysMap.threads_app_secret || config.meta.threadsAppSecret || '').trim();
    const webhookVerifyToken = (
      sysMap.meta_webhook_verify_token ||
      config.meta.webhookVerifyToken ||
      'reneo_meta_verify_2026'
    ).trim();
    return {
      metaAppId,
      metaAppSecret,
      instagramAppId,
      instagramAppSecret,
      instagramConfigId,
      facebookConfigId,
      whatsappConfigId,
      threadsAppId,
      threadsAppSecret,
      webhookVerifyToken,
      reneoOAuthReady: Boolean(config.reneo.oauthUrl),
      directMetaReady: Boolean(metaAppId),
      directInstagramReady: Boolean(instagramAppId && instagramAppSecret),
      unifiedInstagramReady: Boolean(metaAppId && metaAppSecret && instagramConfigId),
      directThreadsReady: Boolean(threadsAppId),
    };
  };

  // Public Connect Link endpoints (no panel login required, validated by token)
  fastify.get<{ Params: { token: string } }>('/connect/:token', async (req, reply) => {
    try {
      const [link] = await db
        .select()
        .from(channelConnectLinks)
        .where(eq(channelConnectLinks.token, req.params.token.trim()));
      if (!link) {
        return reply.status(404).send({ success: false, error: 'Tautan koneksi tidak ditemukan' });
      }
      const isExpired = new Date(link.expiresAt).getTime() < Date.now();
      const oauthCreds = await resolveEffectiveOAuthCredentials();
      return reply.send({
        success: true,
        data: {
          channel: link.channel,
          label: link.label,
          expiresAt: link.expiresAt,
          usedAt: link.usedAt,
          isExpired,
          oauthConfig: {
            reneoOAuthReady: oauthCreds.reneoOAuthReady,
            directMetaReady: oauthCreds.directMetaReady,
            directInstagramReady: oauthCreds.directInstagramReady,
            directThreadsReady: oauthCreds.directThreadsReady,
          },
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  fastify.post<{
    Params: { token: string };
    Body: { name?: string; accountId?: string; accessToken?: string };
  }>('/connect/:token', async (req, reply) => {
    try {
      const [link] = await db
        .select()
        .from(channelConnectLinks)
        .where(eq(channelConnectLinks.token, req.params.token.trim()));
      if (!link) {
        return reply.status(404).send({ success: false, error: 'Tautan koneksi tidak ditemukan' });
      }
      if (link.usedAt) {
        return reply.status(400).send({ success: false, error: 'Tautan ini sudah pernah digunakan' });
      }
      if (new Date(link.expiresAt).getTime() < Date.now()) {
        return reply.status(400).send({ success: false, error: 'Tautan koneksi sudah kedaluwarsa' });
      }

      const name = String(req.body?.name || '').trim();
      const accountId = String(req.body?.accountId || '').trim();
      const accessToken = String(req.body?.accessToken || '').trim();
      if (!name || !accountId || !accessToken) {
        return reply.status(400).send({
          success: false,
          error: 'Nama akun, ID Akun/Page, dan Access Token wajib diisi',
        });
      }

      const targetCompanyId = link.companyId || DEFAULT_COMPANY_ID;
      await licenseService.assertFeature('omnichannel', undefined, targetCompanyId);

      const now = new Date();
      const existingAccRows = await db
        .select()
        .from(channelAccounts)
        .where(
          and(
            eq(channelAccounts.companyId, targetCompanyId),
            eq(channelAccounts.channel, link.channel),
            eq(channelAccounts.accountId, accountId)
          )
        );

      let savedAccount: typeof channelAccounts.$inferSelect;
      if (existingAccRows[0]) {
        const [updatedAcc] = await db
          .update(channelAccounts)
          .set({
            name,
            accessToken,
            isActive: true,
            updatedAt: now,
          })
          .where(eq(channelAccounts.id, existingAccRows[0].id))
          .returning();
        savedAccount = updatedAcc;
      } else {
        await licenseService.assertQuota('channels', 1, targetCompanyId);
        const verifyToken = `reneo_${crypto.randomBytes(8).toString('hex')}`;
        const [createdAcc] = await db
          .insert(channelAccounts)
          .values({
            id: crypto.randomUUID(),
            companyId: targetCompanyId,
            channel: link.channel,
            name,
            accountId,
            accessToken,
            verifyToken,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        savedAccount = createdAcc;
      }

      await db
        .update(channelConnectLinks)
        .set({ usedAt: now, createdChannelAccountId: savedAccount.id })
        .where(eq(channelConnectLinks.id, link.id));

      return reply.status(201).send({
        success: true,
        message: `Akun ${link.channel} berhasil terhubung!`,
        data: maskChannelAccount(savedAccount),
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  // OAuth helpers (Reneo OAuth Broker + Direct Meta/Threads OAuth)
  const getOAuthSecret = () =>
    config.reneo.appToken || process.env.JWT_SECRET || 'reneo_oauth_state_secret';

  const signOAuthState = (payload: Record<string, any>) => {
    const encoded = Buffer.from(JSON.stringify({ ...payload, ts: Date.now() })).toString('base64url');
    const sig = crypto.createHmac('sha256', getOAuthSecret()).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  };

  const verifyOAuthState = (raw: string): Record<string, any> | null => {
    const [encoded, sig] = String(raw || '').split('.');
    if (!encoded || !sig) return null;
    const expected = crypto.createHmac('sha256', getOAuthSecret()).update(encoded).digest('base64url');
    if (sig !== expected) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (Date.now() - Number(parsed.ts || 0) > 15 * 60_000) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  fastify.get('/oauth/config', async (_req: FastifyRequest, reply: FastifyReply) => {
    const creds = await resolveEffectiveOAuthCredentials();
    return reply.send({
      success: true,
      data: {
        reneoOAuthReady: creds.reneoOAuthReady,
        directMetaReady: creds.directMetaReady,
        directInstagramReady: creds.directInstagramReady,
        unifiedInstagramReady: creds.unifiedInstagramReady,
        directThreadsReady: creds.directThreadsReady,
        metaAppId: creds.metaAppId,
        hasMetaAppSecret: Boolean(creds.metaAppSecret),
        instagramConfigId: creds.instagramConfigId,
        instagramAppId: creds.instagramAppId,
        hasInstagramAppSecret: Boolean(creds.instagramAppSecret),
        threadsAppId: creds.threadsAppId,
        hasThreadsAppSecret: Boolean(creds.threadsAppSecret),
        webhookVerifyToken: creds.webhookVerifyToken,
      },
    });
  });

  fastify.put<{
    Body: {
      metaAppId?: string;
      metaAppSecret?: string;
      instagramAppId?: string;
      instagramAppSecret?: string;
      instagramConfigId?: string;
      whatsappConfigId?: string;
      threadsAppId?: string;
      threadsAppSecret?: string;
      webhookVerifyToken?: string;
    };
  }>('/oauth/config', { preHandler: requirePermission('settings.edit') }, async (req, reply) => {
    try {
      if (req.body?.metaAppId !== undefined) {
        await upsertSystemSetting('meta_app_id', String(req.body.metaAppId).trim() || DEFAULT_RENEO_META_APP_ID);
      }
      if (req.body?.metaAppSecret !== undefined && String(req.body.metaAppSecret).trim() !== '') {
        await upsertSystemSetting('meta_app_secret', String(req.body.metaAppSecret).trim());
      }
      if (req.body?.instagramAppId !== undefined) {
        const nextIgId = String(req.body.instagramAppId).trim();
        await upsertSystemSetting('instagram_app_id', nextIgId);
        if (!nextIgId) {
          await upsertSystemSetting('instagram_app_secret', '');
        }
      }
      if (req.body?.instagramAppSecret !== undefined) {
        const nextIgSecret = String(req.body.instagramAppSecret).trim();
        if (nextIgSecret !== '' || req.body?.instagramAppId === '') {
          await upsertSystemSetting('instagram_app_secret', nextIgSecret);
        }
      }
      if (req.body?.instagramConfigId !== undefined) {
        await upsertSystemSetting(
          'instagram_config_id',
          String(req.body.instagramConfigId).trim() || DEFAULT_RENEO_INSTAGRAM_CONFIG_ID
        );
      }
      if (req.body?.whatsappConfigId !== undefined) {
        await upsertSystemSetting('whatsapp_config_id', String(req.body.whatsappConfigId).trim());
      }
      if (req.body?.threadsAppId !== undefined) {
        await upsertSystemSetting('threads_app_id', String(req.body.threadsAppId).trim() || DEFAULT_RENEO_THREADS_APP_ID);
      }
      if (req.body?.threadsAppSecret !== undefined && String(req.body.threadsAppSecret).trim() !== '') {
        await upsertSystemSetting('threads_app_secret', String(req.body.threadsAppSecret).trim());
      }
      if (req.body?.webhookVerifyToken !== undefined && String(req.body.webhookVerifyToken).trim() !== '') {
        await upsertSystemSetting('meta_webhook_verify_token', String(req.body.webhookVerifyToken).trim());
      }
      const creds = await resolveEffectiveOAuthCredentials();
      return reply.send({
        success: true,
        data: {
          reneoOAuthReady: creds.reneoOAuthReady,
          directMetaReady: creds.directMetaReady,
          directInstagramReady: creds.directInstagramReady,
          unifiedInstagramReady: creds.unifiedInstagramReady,
          directThreadsReady: creds.directThreadsReady,
          metaAppId: creds.metaAppId,
          hasMetaAppSecret: Boolean(creds.metaAppSecret),
          instagramConfigId: creds.instagramConfigId,
          instagramAppId: creds.instagramAppId,
          hasInstagramAppSecret: Boolean(creds.instagramAppSecret),
          threadsAppId: creds.threadsAppId,
          hasThreadsAppSecret: Boolean(creds.threadsAppSecret),
          webhookVerifyToken: creds.webhookVerifyToken,
        },
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  fastify.get<{
    Querystring: { channel?: string; connectToken?: string };
  }>('/oauth/start', async (req, reply) => {
    try {
      const channel = String(req.query?.channel || '').trim().toUpperCase();
      const connectToken = String(req.query?.connectToken || '').trim();
      if (!['INSTAGRAM', 'FACEBOOK', 'META', 'THREADS', 'WHATSAPP_CLOUD'].includes(channel)) {
        return reply.status(400).send({ success: false, error: 'Channel OAuth tidak valid' });
      }

      let targetCompanyId = DEFAULT_COMPANY_ID;
      if (connectToken) {
        const [link] = await db
          .select()
          .from(channelConnectLinks)
          .where(eq(channelConnectLinks.token, connectToken));
        if (!link || new Date(link.expiresAt).getTime() < Date.now()) {
          return reply.status(400).send({ success: false, error: 'Link koneksi tidak valid atau kedaluwarsa' });
        }
        targetCompanyId = link.companyId || DEFAULT_COMPANY_ID;
      } else {
        const authCheck = await new Promise<boolean>((resolve) => {
          requirePermission('settings.edit')(req as any, reply as any).then(
            () => resolve(!reply.sent),
            () => resolve(false)
          );
        });
        if (!authCheck) return;
        targetCompanyId = getRequestCompanyId(req);
      }

      await licenseService.assertQuota('channels', 1, targetCompanyId);
      const oauthCreds = await resolveEffectiveOAuthCredentials();

      const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:5000').split(',')[0].trim();
      let appPrefix = '';
      const rawPrefix = String(req.headers['x-forwarded-prefix'] || '').split(',')[0].trim();
      if (rawPrefix && /^\/app\/[^/]+/i.test(rawPrefix)) {
        appPrefix = rawPrefix.replace(/\/+$/, '');
      } else {
        const referer = String(req.headers.referer || '').trim();
        const refMatch = referer.match(/https?:\/\/[^/]+(\/app\/[^/]+)/i);
        if (refMatch) appPrefix = refMatch[1];
      }
      const baseUrl = (config.meta.publicBaseUrl || `${proto}://${host}${appPrefix}`).replace(/\/+$/, '');
      if (/^https:\/\//i.test(baseUrl) && !/^https:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl)) {
        upsertSystemSetting('public_base_url', baseUrl).catch(() => {});
      }
      const callbackUrl = `${baseUrl}/api/channels/oauth/callback`;
      let companySlug = '';
      try {
        const [compRow] = await db
          .select({ slug: companies.slug })
          .from(companies)
          .where(eq(companies.id, targetCompanyId));
        companySlug = String(compRow?.slug || '').trim();
      } catch {
        // ignore lookup error
      }
      const state = signOAuthState({
        channel,
        connectToken: connectToken || null,
        companyId: targetCompanyId,
        companySlug,
        returnBase: baseUrl,
      });

      if (config.reneo.oauthUrl) {
        const lic = await licenseService.getLicense(targetCompanyId);
        const brokerStart = `${config.reneo.oauthUrl.replace(/\/+$/, '')}/start`;
        const target = `${brokerStart}?channel=${encodeURIComponent(channel)}&state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(callbackUrl)}&license_key=${encodeURIComponent(lic.licenseKey || '')}`;
        return reply.redirect(target);
      }

      if (channel === 'THREADS' && oauthCreds.threadsAppId) {
        const target = `https://www.threads.com/oauth/authorize?client_id=${encodeURIComponent(oauthCreds.threadsAppId)}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${encodeURIComponent('threads_basic,threads_content_publish,threads_manage_replies,threads_read_replies,threads_manage_mentions')}&response_type=code&state=${encodeURIComponent(state)}`;
        return reply.redirect(target);
      }

      if (channel === 'INSTAGRAM' && oauthCreds.directInstagramReady) {
        const igState = signOAuthState({
          channel: 'INSTAGRAM',
          igDirect: true,
          connectToken: connectToken || null,
          companyId: targetCompanyId,
          companySlug,
          returnBase: baseUrl,
        });
        const igScope =
          'instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages,instagram_business_content_publish,instagram_business_manage_insights';
        const target = `https://www.instagram.com/oauth/authorize?enable_fb_login=0&force_reauth=0&client_id=${encodeURIComponent(oauthCreds.instagramAppId)}&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&scope=${encodeURIComponent(igScope)}&state=${encodeURIComponent(igState)}`;
        return reply.redirect(target);
      }

      if (channel === 'INSTAGRAM' && oauthCreds.metaAppId && oauthCreds.instagramConfigId && oauthCreds.metaAppSecret) {
        const igUnifiedState = signOAuthState({
          channel: 'INSTAGRAM',
          unifiedConfig: true,
          connectToken: connectToken || null,
          companyId: targetCompanyId,
          companySlug,
          returnBase: baseUrl,
        });
        const target = `https://www.facebook.com/dialog/oauth?client_id=${encodeURIComponent(oauthCreds.metaAppId)}&config_id=${encodeURIComponent(oauthCreds.instagramConfigId)}&override_default_response_type=true&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&prompt=login&state=${encodeURIComponent(igUnifiedState)}`;
        return reply.redirect(target);
      }

      if (channel === 'WHATSAPP_CLOUD' && oauthCreds.metaAppId && oauthCreds.whatsappConfigId && oauthCreds.metaAppSecret) {
        const extras = JSON.stringify({
          featureType: 'whatsapp_business_app_onboarding',
          sessionInfoVersion: '3',
        });
        const target = `https://www.facebook.com/dialog/oauth?client_id=${encodeURIComponent(oauthCreds.metaAppId)}&config_id=${encodeURIComponent(oauthCreds.whatsappConfigId)}&override_default_response_type=true&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&extras=${encodeURIComponent(extras)}&state=${encodeURIComponent(state)}`;
        return reply.redirect(target);
      }

      if ((channel === 'FACEBOOK' || channel === 'META') && oauthCreds.metaAppId && oauthCreds.facebookConfigId && oauthCreds.metaAppSecret) {
        const target = `https://www.facebook.com/dialog/oauth?client_id=${encodeURIComponent(oauthCreds.metaAppId)}&config_id=${encodeURIComponent(oauthCreds.facebookConfigId)}&override_default_response_type=true&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code&state=${encodeURIComponent(state)}`;
        return reply.redirect(target);
      }

      if ((channel === 'INSTAGRAM' || channel === 'FACEBOOK' || channel === 'META' || channel === 'WHATSAPP_CLOUD') && oauthCreds.metaAppId) {
        const scope =
          channel === 'WHATSAPP_CLOUD'
            ? 'whatsapp_business_management,whatsapp_business_messaging,business_management'
            : 'pages_show_list,pages_messaging,pages_manage_posts,pages_read_engagement,pages_manage_metadata,pages_manage_engagement,pages_read_user_content,business_management,instagram_basic,instagram_manage_messages,instagram_manage_comments,instagram_content_publish';
        // When metaAppSecret is configured, use code flow; otherwise use zero-secret Client OAuth token flow (response_type=token)
        const responseType = oauthCreds.metaAppSecret ? 'code' : 'token';
        const target = `https://www.facebook.com/v20.0/dialog/oauth?client_id=${encodeURIComponent(oauthCreds.metaAppId)}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${encodeURIComponent(scope)}&response_type=${responseType}&auth_type=rerequest&state=${encodeURIComponent(state)}`;
        return reply.redirect(target);
      }

      return reply.status(400).send({
        success: false,
        error: 'Kredensial OAuth Meta/Threads belum lengkap. Isi App Secret di Pengaturan → Omnichannel → Konfigurasi OAuth.',
      });
    } catch (error: any) {
      return reply.status(500).send({ success: false, error: error.message });
    }
  });

  fastify.get<{
    Querystring: {
      code?: string;
      access_token?: string;
      grant_code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };
  }>('/oauth/callback', async (req, reply) => {
    // Bridge URL hash fragment (#access_token=...&state=...) from zero-secret Client OAuth token flow into query params
    if (
      !req.query?.code &&
      !req.query?.access_token &&
      !req.query?.grant_code &&
      !req.query?.error
    ) {
      return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>Menghubungkan Akun...</title></head>
<body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f9fafb;color:#374151;font-size:13px;">
  <div>Menyelesaikan otorisasi akun...</div>
  <script>
    (function(){
      var h = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
      if (h && (h.indexOf('access_token=') !== -1 || h.indexOf('error=') !== -1)) {
        var sep = window.location.search ? '&' : '?';
        window.location.replace(window.location.pathname + window.location.search + sep + h);
      } else {
        window.location.replace('/settings/omnichannel?oauth=error&msg=' + encodeURIComponent('Otorisasi dibatalkan atau token tidak ditemukan.'));
      }
    })();
  </script>
</body></html>`);
    }

    const parsedState = verifyOAuthState(String(req.query?.state || ''));
    const returnBase = parsedState?.returnBase || config.frontendUrl.replace(/\/+$/, '');
    const companySlugSeg = parsedState?.companySlug ? `/${encodeURIComponent(String(parsedState.companySlug))}` : '';
    const failRedirect = (msg: string) => {
      const dest = parsedState?.connectToken
        ? `${returnBase}/connect-channel?token=${encodeURIComponent(parsedState.connectToken)}&oauth=error&msg=${encodeURIComponent(msg)}`
        : `${returnBase}${companySlugSeg}/settings/omnichannel?oauth=error&msg=${encodeURIComponent(msg)}`;
      return reply.redirect(dest);
    };

    try {
      if (req.query?.error) {
        return failRedirect(req.query.error_description || req.query.error);
      }
      if (!parsedState) {
        return failRedirect('Sesi OAuth tidak valid atau kedaluwarsa.');
      }

      const accountsToSave: Array<{
        channel: string;
        name: string;
        accountId: string;
        accessToken: string;
        subscribePageId?: string;
        subscribePageToken?: string;
      }> = [];
      const debugNotes: string[] = [];

      if (req.query?.grant_code && config.reneo.oauthUrl) {
        const exchangeRes = await axios.post(
          `${config.reneo.oauthUrl.replace(/\/+$/, '')}/exchange`,
          { grant_code: req.query.grant_code, app_token: config.reneo.appToken },
          { timeout: 15000 }
        );
        const list = exchangeRes.data?.data?.accounts || exchangeRes.data?.accounts || [];
        for (const item of list) {
          if (item.channel && item.accountId && item.accessToken) {
            accountsToSave.push({
              channel: String(item.channel).toUpperCase(),
              name: String(item.name || item.accountId),
              accountId: String(item.accountId),
              accessToken: String(item.accessToken),
            });
          }
        }
      } else if (req.query?.code || req.query?.access_token) {
        const oauthCreds = await resolveEffectiveOAuthCredentials();
        const callbackUrl = `${returnBase}/api/channels/oauth/callback`;
        if (parsedState.channel === 'INSTAGRAM' && parsedState.igDirect && req.query?.code && oauthCreds.instagramAppId && oauthCreds.instagramAppSecret) {
          const cleanCode = String(req.query.code).replace(/#_$/, '').trim();
          const tokenRes = await axios.post(
            'https://api.instagram.com/oauth/access_token',
            new URLSearchParams({
              client_id: oauthCreds.instagramAppId,
              client_secret: oauthCreds.instagramAppSecret,
              grant_type: 'authorization_code',
              redirect_uri: callbackUrl,
              code: cleanCode,
            }).toString(),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
          );
          const firstEntry = Array.isArray(tokenRes.data?.data) ? tokenRes.data.data[0] : tokenRes.data;
          let igToken = String(firstEntry?.access_token || '').trim();
          const fallbackIgId = String(firstEntry?.user_id || '').trim();
          if (igToken) {
            try {
              const longIgRes = await axios.get('https://graph.instagram.com/access_token', {
                params: {
                  grant_type: 'ig_exchange_token',
                  client_secret: oauthCreds.instagramAppSecret,
                  access_token: igToken,
                },
                timeout: 10000,
              });
              if (longIgRes.data?.access_token) {
                igToken = String(longIgRes.data.access_token).trim();
              }
            } catch {
              // fallback to short-lived IG token
            }
            const meRes = await axios.get('https://graph.instagram.com/v21.0/me', {
              params: {
                fields: 'id,user_id,username,name,account_type',
                access_token: igToken,
              },
              timeout: 10000,
            });
            const igUserId = String(meRes.data?.user_id || meRes.data?.id || fallbackIgId);
            const igDisplay = meRes.data?.username
              ? `@${meRes.data.username}`
              : meRes.data?.name || 'Instagram';
            accountsToSave.push({
              channel: 'INSTAGRAM',
              name: igDisplay,
              accountId: igUserId,
              accessToken: igToken,
            });
            // Auto-subscribe IG account to real-time DM & comment webhooks
            axios
              .post('https://graph.instagram.com/v21.0/me/subscribed_apps', null, {
                params: {
                  subscribed_fields: 'messages,comments,messaging_postbacks,message_reactions',
                  access_token: igToken,
                },
                timeout: 8000,
              })
              .catch(() => {});
          }
        } else if (parsedState.channel === 'THREADS' && oauthCreds.threadsAppId) {
          let shortToken = String(req.query?.access_token || '').trim();
          let fallbackUserId = '';
          if (!shortToken && req.query?.code && oauthCreds.threadsAppSecret) {
            const cleanThreadsCode = String(req.query.code).replace(/#_$/, '').trim();
            const tokenRes = await axios.post(
              'https://graph.threads.net/oauth/access_token',
              new URLSearchParams({
                client_id: oauthCreds.threadsAppId,
                client_secret: oauthCreds.threadsAppSecret,
                grant_type: 'authorization_code',
                redirect_uri: callbackUrl,
                code: cleanThreadsCode,
              }).toString(),
              { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
            );
            shortToken = tokenRes.data?.access_token || '';
            fallbackUserId = String(tokenRes.data?.user_id || '');
          }
          if (shortToken) {
            let finalThreadsToken = shortToken;
            if (oauthCreds.threadsAppSecret) {
              try {
                const longRes = await axios.get('https://graph.threads.net/access_token', {
                  params: {
                    grant_type: 'th_exchange_token',
                    client_secret: oauthCreds.threadsAppSecret,
                    access_token: shortToken,
                  },
                  timeout: 10000,
                });
                if (longRes.data?.access_token) {
                  finalThreadsToken = longRes.data.access_token;
                }
              } catch {
                // fallback to short token if exchange fails
              }
            }
            const meRes = await axios.get('https://graph.threads.net/v1.0/me', {
              params: { fields: 'id,username,name', access_token: finalThreadsToken },
              timeout: 10000,
            });
            accountsToSave.push({
              channel: 'THREADS',
              name: meRes.data?.username ? `@${meRes.data.username}` : meRes.data?.name || 'Threads',
              accountId: String(meRes.data?.id || fallbackUserId),
              accessToken: finalThreadsToken,
            });
          }
        } else if (oauthCreds.metaAppId) {
          let shortUserToken = String(req.query?.access_token || '').trim();
          if (!shortUserToken && req.query?.code && oauthCreds.metaAppSecret) {
            const cleanMetaCode = String(req.query.code).replace(/#_$/, '').trim();
            const tokenRes = await axios.get('https://graph.facebook.com/v21.0/oauth/access_token', {
              params: {
                client_id: oauthCreds.metaAppId,
                client_secret: oauthCreds.metaAppSecret,
                redirect_uri: callbackUrl,
                code: cleanMetaCode,
              },
              timeout: 15000,
            });
            shortUserToken = tokenRes.data?.access_token || '';
          }
          if (shortUserToken) {
            // Preserve never-expiring System User Access Token from Unified Login (config_id);
            // only exchange classic User Access Tokens via fb_exchange_token.
            let userToken = shortUserToken;
            if (oauthCreds.metaAppSecret && !parsedState.unifiedConfig) {
              try {
                const longUserRes = await axios.get('https://graph.facebook.com/v21.0/oauth/access_token', {
                  params: {
                    grant_type: 'fb_exchange_token',
                    client_id: oauthCreds.metaAppId,
                    client_secret: oauthCreds.metaAppSecret,
                    fb_exchange_token: shortUserToken,
                  },
                  timeout: 15000,
                });
                if (longUserRes.data?.access_token) {
                  userToken = longUserRes.data.access_token;
                }
              } catch {
                // fallback to direct user token
              }
            }

            // Discover WhatsApp Business Accounts (Cloud API & Coexistence)
            if (parsedState.channel === 'WHATSAPP_CLOUD') {
              const seenWaPhoneIds = new Set<string>();
              const wabaIdsToSubscribe = new Set<string>();
              const pushWaPhones = (wabaId: string, wabaName: string, phones: any[]) => {
                if (wabaId) wabaIdsToSubscribe.add(wabaId);
                for (const ph of phones) {
                  const pid = String(ph?.id || '').trim();
                  if (!pid || seenWaPhoneIds.has(pid)) continue;
                  seenWaPhoneIds.add(pid);
                  const display =
                    String(ph?.verified_name || '').trim() ||
                    String(ph?.display_phone_number || '').trim() ||
                    wabaName ||
                    `WhatsApp ${pid.slice(-4)}`;
                  accountsToSave.push({
                    channel: 'WHATSAPP_CLOUD',
                    name: display,
                    accountId: pid,
                    accessToken: userToken,
                  });
                }
              };

              try {
                const bizWaRes = await axios.get('https://graph.facebook.com/v20.0/me/businesses', {
                  params: {
                    fields:
                      'id,name,owned_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name}},client_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name}}',
                    access_token: userToken,
                  },
                  timeout: 15000,
                });
                for (const biz of bizWaRes.data?.data || []) {
                  const wabas = [
                    ...(biz.owned_whatsapp_business_accounts?.data || []),
                    ...(biz.client_whatsapp_business_accounts?.data || []),
                  ];
                  for (const waba of wabas) {
                    pushWaPhones(
                      String(waba?.id || ''),
                      String(waba?.name || biz.name || ''),
                      Array.isArray(waba?.phone_numbers?.data) ? waba.phone_numbers.data : []
                    );
                  }
                }
              } catch {
                // fallback to debug_token granular_scopes
              }

              if (seenWaPhoneIds.size === 0 && oauthCreds.metaAppId && oauthCreds.metaAppSecret) {
                try {
                  const debugRes = await axios.get('https://graph.facebook.com/v20.0/debug_token', {
                    params: {
                      input_token: userToken,
                      access_token: `${oauthCreds.metaAppId}|${oauthCreds.metaAppSecret}`,
                    },
                    timeout: 10000,
                  });
                  const scopes: any[] = Array.isArray(debugRes.data?.data?.granular_scopes)
                    ? debugRes.data.data.granular_scopes
                    : [];
                  const wabaIds = new Set<string>();
                  for (const sc of scopes) {
                    if (String(sc.scope || '').startsWith('whatsapp_business_') && Array.isArray(sc.target_ids)) {
                      for (const tid of sc.target_ids) {
                        if (tid) wabaIds.add(String(tid));
                      }
                    }
                  }
                  for (const wabaId of wabaIds) {
                    try {
                      const phRes = await axios.get(
                        `https://graph.facebook.com/v20.0/${encodeURIComponent(wabaId)}/phone_numbers`,
                        {
                          params: { fields: 'id,display_phone_number,verified_name', access_token: userToken },
                          timeout: 10000,
                        }
                      );
                      pushWaPhones(wabaId, '', Array.isArray(phRes.data?.data) ? phRes.data.data : []);
                    } catch {
                      // ignore
                    }
                  }
                } catch {
                  // ignore
                }
              }

              // Subscribe WABA to app webhooks (messages + smb_message_echoes for Coexistence)
              for (const wabaId of wabaIdsToSubscribe) {
                axios
                  .post(
                    `https://graph.facebook.com/v20.0/${encodeURIComponent(wabaId)}/subscribed_apps`,
                    null,
                    { params: { access_token: userToken }, timeout: 8000 }
                  )
                  .catch(() => {});
              }
            }

            const seenIgIds = new Set<string>();
            try {
              const pagesRes = await axios.get('https://graph.facebook.com/v20.0/me/accounts', {
                params: {
                  limit: 100,
                  fields:
                    'id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}',
                  access_token: userToken,
                },
                timeout: 15000,
              });
              for (const page of pagesRes.data?.data || []) {
                const pageToken = String(page.access_token || userToken);
                const wantFacebook = parsedState.channel === 'FACEBOOK' || parsedState.channel === 'META';
                const wantInstagram = parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META';

                if (wantFacebook) {
                  accountsToSave.push({
                    channel: 'FACEBOOK',
                    name: String(page.name || page.id),
                    accountId: String(page.id),
                    accessToken: pageToken,
                    subscribePageId: String(page.id),
                    subscribePageToken: pageToken,
                  });
                }
                const ig = page.instagram_business_account || page.connected_instagram_account;
                if (wantInstagram && ig?.id && !seenIgIds.has(String(ig.id))) {
                  seenIgIds.add(String(ig.id));
                  accountsToSave.push({
                    channel: 'INSTAGRAM',
                    name: ig.username ? `@${ig.username}` : ig.name || page.name,
                    accountId: String(ig.id),
                    accessToken: pageToken,
                    subscribePageId: String(page.id),
                    subscribePageToken: pageToken,
                  });
                }
              }
            } catch (err: any) {
              // Unified Login for Instagram may omit pages_show_list; fall through to /me/businesses and /debug_token
              debugNotes.push(`me/accounts: ${err?.response?.data?.error?.message || err.message}`);
            }

            const pushDiscoveredIg = (
              ig: { id?: string; user_id?: string; username?: string; name?: string },
              tokenForIg: string,
              fallbackName: string,
              subscribePage?: { id: string; token: string }
            ) => {
              const igId = String(ig?.id || ig?.user_id || '').trim();
              if (!igId || seenIgIds.has(igId)) return;
              seenIgIds.add(igId);
              accountsToSave.push({
                channel: 'INSTAGRAM',
                name: ig.username ? `@${ig.username}` : ig.name || fallbackName || 'Instagram',
                accountId: igId,
                accessToken: tokenForIg,
                ...(subscribePage
                  ? { subscribePageId: subscribePage.id, subscribePageToken: subscribePage.token }
                  : {}),
              });
            };

            const igTargetIds = new Set<string>();
            const bizTargetIds = new Set<string>();
            const pageTargetIds = new Set<string>();

            // Inspect granular_scopes via /debug_token first so System User / Business Portfolio target IDs are always captured
            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0 &&
              oauthCreds.metaAppId &&
              oauthCreds.metaAppSecret
            ) {
              try {
                const debugRes = await axios.get('https://graph.facebook.com/v21.0/debug_token', {
                  params: {
                    input_token: userToken,
                    access_token: `${oauthCreds.metaAppId}|${oauthCreds.metaAppSecret}`,
                  },
                  timeout: 10000,
                });
                const scopes: any[] = Array.isArray(debugRes.data?.data?.granular_scopes)
                  ? debugRes.data.data.granular_scopes
                  : [];
                const grantedScopeNames = Array.isArray(debugRes.data?.data?.scopes)
                  ? debugRes.data.data.scopes
                  : scopes.map((sc) => sc.scope);
                const granularSummary = scopes
                  .map((sc) =>
                    Array.isArray(sc.target_ids) && sc.target_ids.length > 0
                      ? `${sc.scope}(${sc.target_ids.length})`
                      : sc.scope
                  )
                  .join(',');
                debugNotes.push(`granted-scopes: ${JSON.stringify(grantedScopeNames)}`);
                if (granularSummary) {
                  debugNotes.push(`granular: ${granularSummary}`);
                }
                for (const sc of scopes) {
                  const scopeName = String(sc.scope || '');
                  const targets = Array.isArray(sc.target_ids) ? sc.target_ids : [];
                  if (scopeName.startsWith('instagram_')) {
                    for (const tid of targets) if (tid) igTargetIds.add(String(tid));
                  } else if (scopeName === 'business_management') {
                    for (const tid of targets) if (tid) bizTargetIds.add(String(tid));
                  } else if (scopeName.startsWith('pages_')) {
                    for (const tid of targets) if (tid) pageTargetIds.add(String(tid));
                  }
                }
              } catch (err: any) {
                debugNotes.push(`debug_token: ${err?.response?.data?.error?.message || err.message}`);
              }
            }

            // Fallback 1: System User assigned Instagram accounts & assigned pages (/me/assigned_*)
            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0
            ) {
              try {
                let assignedList: any[] = [];
                try {
                  const assignedIgRes = await axios.get(
                    'https://graph.facebook.com/v21.0/me/assigned_instagram_accounts',
                    { params: { fields: 'id,username,name', access_token: userToken }, timeout: 10000 }
                  );
                  assignedList = Array.isArray(assignedIgRes.data?.data) ? assignedIgRes.data.data : [];
                } catch {
                  const rawAssignedRes = await axios.get(
                    'https://graph.facebook.com/v21.0/me/assigned_instagram_accounts',
                    { params: { access_token: userToken }, timeout: 10000 }
                  );
                  assignedList = Array.isArray(rawAssignedRes.data?.data) ? rawAssignedRes.data.data : [];
                }
                for (const ig of assignedList) {
                  const igId = String(ig?.id || '').trim();
                  if (!igId) continue;
                  if (ig?.username || ig?.name) {
                    pushDiscoveredIg(ig, userToken, 'Instagram');
                  } else {
                    try {
                      const igDetail = await axios.get(
                        `https://graph.facebook.com/v21.0/${encodeURIComponent(igId)}`,
                        { params: { fields: 'id,username,name', access_token: userToken }, timeout: 8000 }
                      );
                      pushDiscoveredIg(igDetail.data || { id: igId }, userToken, 'Instagram');
                    } catch {
                      pushDiscoveredIg({ id: igId, name: `Instagram ${igId}` }, userToken, `Instagram ${igId}`);
                    }
                  }
                }
              } catch (err: any) {
                debugNotes.push(
                  `me/assigned_instagram_accounts: ${err?.response?.data?.error?.message || err.message}`
                );
              }
            }

            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0
            ) {
              try {
                const assignedPagesRes = await axios.get(
                  'https://graph.facebook.com/v21.0/me/assigned_pages',
                  {
                    params: {
                      fields:
                        'id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}',
                      access_token: userToken,
                    },
                    timeout: 10000,
                  }
                );
                for (const page of assignedPagesRes.data?.data || []) {
                  const pageToken = String(page.access_token || userToken);
                  const ig = page.instagram_business_account || page.connected_instagram_account;
                  if (ig?.id) {
                    pushDiscoveredIg(ig, pageToken, page.name || 'Instagram', {
                      id: String(page.id),
                      token: pageToken,
                    });
                  }
                }
              } catch (err: any) {
                debugNotes.push(`me/assigned_pages: ${err?.response?.data?.error?.message || err.message}`);
              }
            }

            // Fallback 2: inspect Meta Business Portfolios (/me/businesses UNION business_management target_ids)
            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0
            ) {
              const bizEntries = new Map<string, string>();
              for (const bid of bizTargetIds) {
                bizEntries.set(bid, '');
              }
              try {
                const bizRes = await axios.get('https://graph.facebook.com/v21.0/me/businesses', {
                  params: { fields: 'id,name', access_token: userToken },
                  timeout: 12000,
                });
                for (const biz of bizRes.data?.data || []) {
                  const bizId = String(biz?.id || '').trim();
                  if (bizId) bizEntries.set(bizId, String(biz?.name || ''));
                }
              } catch (err: any) {
                debugNotes.push(`me/businesses: ${err?.response?.data?.error?.message || err.message}`);
              }

              for (const [bizId, bizName] of bizEntries.entries()) {
                for (const edge of [
                  'instagram_accounts',
                  'owned_instagram_accounts',
                  'client_instagram_accounts',
                  'instagram_business_accounts',
                ]) {
                  try {
                    const igRes = await axios.get(
                      `https://graph.facebook.com/v21.0/${encodeURIComponent(bizId)}/${edge}`,
                      { params: { fields: 'id,username,name', access_token: userToken }, timeout: 10000 }
                    );
                    for (const ig of igRes.data?.data || []) {
                      pushDiscoveredIg(ig, userToken, bizName || 'Instagram');
                    }
                  } catch (edgeErr: any) {
                    debugNotes.push(
                      `${bizId}/${edge}: ${edgeErr?.response?.data?.error?.message || edgeErr.message}`
                    );
                  }
                }

                if (seenIgIds.size === 0) {
                  for (const pageEdge of ['owned_pages', 'client_pages']) {
                    try {
                      const bPagesRes = await axios.get(
                        `https://graph.facebook.com/v21.0/${encodeURIComponent(bizId)}/${pageEdge}`,
                        {
                          params: {
                            fields:
                              'id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}',
                            access_token: userToken,
                          },
                          timeout: 10000,
                        }
                      );
                      for (const page of bPagesRes.data?.data || []) {
                        const pageToken = String(page.access_token || userToken);
                        const ig = page.instagram_business_account || page.connected_instagram_account;
                        if (ig?.id) {
                          pushDiscoveredIg(ig, pageToken, page.name || bizName || 'Instagram', {
                            id: String(page.id),
                            token: pageToken,
                          });
                        }
                      }
                    } catch (edgeErr: any) {
                      debugNotes.push(
                        `${bizId}/${pageEdge}: ${edgeErr?.response?.data?.error?.message || edgeErr.message}`
                      );
                    }
                  }
                }
              }
            }

            // Fallback 3: inspect page target_ids & instagram target_ids from granular_scopes directly
            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0 &&
              pageTargetIds.size > 0
            ) {
              for (const pageId of pageTargetIds) {
                try {
                  const pNode = await axios.get(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}`, {
                    params: {
                      fields:
                        'id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}',
                      access_token: userToken,
                    },
                    timeout: 8000,
                  });
                  const pageToken = String(pNode.data?.access_token || userToken);
                  const ig = pNode.data?.instagram_business_account || pNode.data?.connected_instagram_account;
                  if (ig?.id) {
                    pushDiscoveredIg(ig, pageToken, pNode.data?.name || 'Instagram', {
                      id: String(pNode.data?.id || pageId),
                      token: pageToken,
                    });
                  }
                } catch (err: any) {
                  debugNotes.push(`page/${pageId}: ${err?.response?.data?.error?.message || err.message}`);
                }
              }
            }

            if (
              (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') &&
              seenIgIds.size === 0 &&
              igTargetIds.size > 0
            ) {
              for (const igId of igTargetIds) {
                if (seenIgIds.has(igId)) continue;
                try {
                  let igData: any = null;
                  try {
                    const igNode = await axios.get(`https://graph.facebook.com/v21.0/${encodeURIComponent(igId)}`, {
                      params: { fields: 'id,username,name', access_token: userToken },
                      timeout: 8000,
                    });
                    igData = igNode.data;
                  } catch {
                    const igGraphNode = await axios.get(`https://graph.instagram.com/v21.0/${encodeURIComponent(igId)}`, {
                      params: { fields: 'id,user_id,username,name', access_token: userToken },
                      timeout: 8000,
                    });
                    igData = igGraphNode.data;
                  }
                  pushDiscoveredIg(
                    {
                      id: String(igData?.id || igData?.user_id || igId),
                      username: igData?.username,
                      name: igData?.name,
                    },
                    userToken,
                    'Instagram'
                  );
                } catch {
                  pushDiscoveredIg({ id: igId, name: `Instagram ${igId}` }, userToken, `Instagram ${igId}`);
                }
              }
            }

            // Fallback 4: try graph.instagram.com/v21.0/me for Unified Login tokens without granular target_ids
            if ((parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META') && seenIgIds.size === 0) {
              try {
                const meIgRes = await axios.get('https://graph.instagram.com/v21.0/me', {
                  params: { fields: 'id,user_id,username,name', access_token: userToken },
                  timeout: 8000,
                });
                const igUserId = String(meIgRes.data?.user_id || meIgRes.data?.id || '').trim();
                if (igUserId && !seenIgIds.has(igUserId)) {
                  pushDiscoveredIg(
                    {
                      id: igUserId,
                      username: meIgRes.data?.username,
                      name: meIgRes.data?.name,
                    },
                    userToken,
                    'Instagram'
                  );
                }
              } catch (err: any) {
                debugNotes.push(`graph.instagram.com/me: ${err?.response?.data?.error?.message || err.message}`);
              }
            }

            if (seenIgIds.size === 0 && (parsedState.channel === 'INSTAGRAM' || parsedState.channel === 'META')) {
              console.error('[OAuth Instagram] Tidak ditemukan akun IG. Debug:', debugNotes.join(' | '));
            }
          }
        }
      }

      if (accountsToSave.length === 0) {
        const emptyHint =
          parsedState.channel === 'INSTAGRAM'
            ? `Tidak ditemukan akun Instagram Bisnis/Kreator dari otorisasi Meta Unified Login. Pastikan akun Instagram profesional Anda dipilih saat dialog otorisasi Meta. [debug: ${debugNotes.join(' | ').slice(0, 600)}]`
            : 'Tidak ada akun kanal yang berhasil diambil dari OAuth.';
        return failRedirect(emptyHint);
      }

      const targetCompanyId = String(parsedState.companyId || '').trim() || DEFAULT_COMPANY_ID;
      const now = new Date();
      let firstCreatedId = '';
      let savedCount = 0;
      const subscribedPages = new Set<string>();

      for (const acc of accountsToSave) {
        const existing = await db
          .select()
          .from(channelAccounts)
          .where(
            and(
              eq(channelAccounts.companyId, targetCompanyId),
              eq(channelAccounts.channel, acc.channel),
              eq(channelAccounts.accountId, acc.accountId)
            )
          );
        if (existing.length > 0) {
          await db
            .update(channelAccounts)
            .set({ name: acc.name, accessToken: acc.accessToken, isActive: true, updatedAt: now })
            .where(eq(channelAccounts.id, existing[0].id));
          if (!firstCreatedId) firstCreatedId = existing[0].id;
          savedCount += 1;
        } else {
          try {
            await licenseService.assertQuota('channels', 1, targetCompanyId);
          } catch {
            // Stop adding more new accounts once license channel quota is reached
            break;
          }
          const newId = crypto.randomUUID();
          await db.insert(channelAccounts).values({
            id: newId,
            companyId: targetCompanyId,
            channel: acc.channel,
            name: acc.name,
            accountId: acc.accountId,
            accessToken: acc.accessToken,
            verifyToken: `reneo_${crypto.randomBytes(8).toString('hex')}`,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          });
          if (!firstCreatedId) firstCreatedId = newId;
          savedCount += 1;
        }

        // Best-effort auto-subscribe Facebook Page webhook so DMs & comments flow automatically
        if (acc.subscribePageId && acc.subscribePageToken && !subscribedPages.has(acc.subscribePageId)) {
          subscribedPages.add(acc.subscribePageId);
          axios
            .post(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(acc.subscribePageId)}/subscribed_apps`,
              null,
              {
                params: {
                  subscribed_fields: 'messages,messaging_postbacks,feed',
                  access_token: acc.subscribePageToken,
                },
                timeout: 8000,
              }
            )
            .catch(() => {});
        }

        // Best-effort auto-subscribe Instagram Unified Login account webhook so DMs & comments flow automatically
        if (acc.channel === 'INSTAGRAM' && acc.accountId && acc.accessToken && !/^(IGA|IGQ)/i.test(acc.accessToken)) {
          axios
            .post(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(acc.accountId)}/subscribed_apps`,
              null,
              {
                params: {
                  subscribed_fields: 'messages,comments,messaging_postbacks,message_reactions',
                  access_token: acc.accessToken,
                },
                timeout: 8000,
              }
            )
            .catch(() => {});
        }
      }

      if (savedCount === 0) {
        return failRedirect('Kuota channel paket lisensi sudah penuh.');
      }

      // Trigger lightweight initial omnichannel inbox sync in background right after connecting accounts
      void runWithCompany(targetCompanyId, () =>
        syncCompanyOmnichannelMessages(targetCompanyId, { initialConnect: true })
      ).catch(() => null);

      if (parsedState.connectToken && firstCreatedId) {
        await db
          .update(channelConnectLinks)
          .set({ usedAt: now, createdChannelAccountId: firstCreatedId })
          .where(eq(channelConnectLinks.token, parsedState.connectToken));
        return reply.redirect(
          `${returnBase}/connect-channel?token=${encodeURIComponent(parsedState.connectToken)}&oauth=success&count=${savedCount}&channel=${encodeURIComponent(String(parsedState.channel || ''))}`
        );
      }

      return reply.redirect(`${returnBase}${companySlugSeg}/settings/omnichannel?oauth=success&count=${savedCount}`);
    } catch (error: any) {
      return failRedirect(error.response?.data?.error?.message || error.message || 'OAuth gagal');
    }
  });
}
