import axios from 'axios';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { channelAccounts, chatMessages, contactIdentities, contacts, conversations, socialComments } from '../db/schema';
import { upsertInboundChannelMessage, upsertOutboundChannelEcho } from './channel.service';
import { liveEvents } from './events.service';
import { listActiveCompanyIds, runWithCompany } from './tenantContext';
import crypto from 'crypto';

const subscribedIgWebhookAccounts = new Set<string>();
const lastIgCommentSyncAt = new Map<string, number>();
const lastManualSyncAt = new Map<string, number>();
let metaRateLimitedUntil = 0;

const DEFAULT_BG_SYNC_INTERVAL_MS = Math.max(
  60_000,
  parseInt(process.env.OMNICHANNEL_SYNC_INTERVAL_MS || String(5 * 60 * 1000), 10) || 5 * 60 * 1000
);
const IG_COMMENT_BG_SYNC_MIN_INTERVAL_MS = 15 * 60 * 1000;
const MANUAL_SYNC_DEBOUNCE_MS = 60 * 1000;
const META_RATE_LIMIT_COOLDOWN_MS = 20 * 60 * 1000;
const META_HIGH_USAGE_COOLDOWN_MS = 15 * 60 * 1000;

export function shouldPollChannelInBackground(
  channel: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const ch = String(channel || '').toUpperCase();
  // Meta (Instagram & Facebook) delivers DMs, echoes, and comments in real time via Webhooks.
  // Polling Graph API /conversations in the background consumes Meta's tiny App-Level limit (200 calls/hr/user)
  // and triggers (#4) Application request limit reached, so it is disabled by default unless explicitly opted in.
  if (ch === 'INSTAGRAM' || ch === 'FACEBOOK') {
    return env.OMNICHANNEL_BG_SYNC_META === 'true';
  }
  return ch === 'THREADS';
}

export function isMetaRateLimitError(err: any): boolean {
  const code = Number(err?.response?.data?.error?.code || 0);
  if ([4, 17, 32, 613].includes(code)) return true;
  const msg = String(err?.response?.data?.error?.message || err?.message || '').toLowerCase();
  return msg.includes('request limit reached') || msg.includes('rate limit');
}

export function noteMetaRateLimitHit(cooldownMs = META_RATE_LIMIT_COOLDOWN_MS): void {
  const nextUntil = Date.now() + Math.max(60_000, cooldownMs);
  if (nextUntil > metaRateLimitedUntil) {
    metaRateLimitedUntil = nextUntil;
  }
}

export function isMetaRateLimited(nowMs = Date.now()): boolean {
  return nowMs < metaRateLimitedUntil;
}

export function resetMetaRateLimitForTests(): void {
  metaRateLimitedUntil = 0;
}

export function parseMetaMaxUsagePercent(headers?: Record<string, any> | null): number {
  if (!headers) return 0;
  let maxPct = 0;
  const inspectUsageObj = (obj: any) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of ['call_count', 'total_cputime', 'total_time']) {
      const val = Number(obj[key]);
      if (Number.isFinite(val) && val > maxPct) maxPct = val;
    }
  };
  const appUsageRaw = headers['x-app-usage'] || headers['X-App-Usage'];
  if (typeof appUsageRaw === 'string' && appUsageRaw.trim()) {
    try {
      inspectUsageObj(JSON.parse(appUsageRaw));
    } catch {
      // ignore malformed header
    }
  }
  const bucuRaw = headers['x-business-use-case-usage'] || headers['X-Business-Use-Case-Usage'];
  if (typeof bucuRaw === 'string' && bucuRaw.trim()) {
    try {
      const parsed = JSON.parse(bucuRaw);
      if (parsed && typeof parsed === 'object') {
        for (const entries of Object.values(parsed)) {
          if (Array.isArray(entries)) {
            for (const entry of entries) inspectUsageObj(entry);
          }
        }
      }
    } catch {
      // ignore malformed header
    }
  }
  return maxPct;
}

function observeMetaResponseHeaders(headers?: Record<string, any> | null): void {
  const pct = parseMetaMaxUsagePercent(headers);
  if (pct >= 75) {
    noteMetaRateLimitHit(META_HIGH_USAGE_COOLDOWN_MS);
  }
}

function isInstagramLoginToken(token?: string | null): boolean {
  const t = String(token || '').trim();
  return t.startsWith('IGA') || t.startsWith('IGQ');
}

export function getInstagramGraphBaseUrl(token?: string | null): string {
  return isInstagramLoginToken(token)
    ? 'https://graph.instagram.com/v21.0'
    : 'https://graph.facebook.com/v21.0';
}

export interface OmnichannelSyncResult {
  accountsChecked: number;
  messagesSynced: number;
  commentsSynced: number;
  errors: string[];
  details?: Array<{
    channel: string;
    account: string;
    threadsFound: number;
    hint?: string;
  }>;
}

// Sync Instagram DMs (via Graph Conversations API) + Threads replies into CRM Inbox
export async function syncCompanyOmnichannelMessages(
  companyId: string,
  options?: { manual?: boolean; initialConnect?: boolean }
): Promise<OmnichannelSyncResult> {
  const isManual = Boolean(options?.manual);
  const isInitialConnect = Boolean(options?.initialConnect);
  const result: OmnichannelSyncResult = {
    accountsChecked: 0,
    messagesSynced: 0,
    commentsSynced: 0,
    errors: [],
    details: [],
  };

  if (isManual) {
    const prevManual = lastManualSyncAt.get(companyId) || 0;
    const elapsed = Date.now() - prevManual;
    if (elapsed < MANUAL_SYNC_DEBOUNCE_MS) {
      const waitSec = Math.max(1, Math.ceil((MANUAL_SYNC_DEBOUNCE_MS - elapsed) / 1000));
      result.errors.push(`Tunggu ${waitSec} detik sebelum sinkronisasi manual lagi agar kuota Meta API tetap aman.`);
      return result;
    }
    lastManualSyncAt.set(companyId, Date.now());
  }

  const activeAccounts = await db
    .select()
    .from(channelAccounts)
    .where(and(eq(channelAccounts.companyId, companyId), eq(channelAccounts.isActive, true)));

  const socialAccounts = activeAccounts.filter(
    (a) => a.accessToken && ['INSTAGRAM', 'FACEBOOK', 'THREADS'].includes(a.channel)
  );

  for (const acc of socialAccounts) {
    // Background polling only runs for channels without real-time webhooks (Threads) unless opted in
    if (!isManual && !isInitialConnect && !shouldPollChannelInBackground(acc.channel)) {
      continue;
    }
    result.accountsChecked += 1;
    const token = String(acc.accessToken || '').trim();
    if (!token) continue;

    if ((acc.channel === 'INSTAGRAM' || acc.channel === 'FACEBOOK') && isMetaRateLimited()) {
      if (isManual) {
        const minsLeft = Math.max(1, Math.ceil((metaRateLimitedUntil - Date.now()) / 60_000));
        result.errors.push(
          `${acc.name}: Kuota Meta API sedang dalam jeda pemulihan (~${minsLeft} menit) untuk mencegah error #4.`
        );
      }
      continue;
    }

    try {
      if (acc.channel === 'INSTAGRAM') {
        const graphBase = getInstagramGraphBaseUrl(token);
        const isDirect = isInstagramLoginToken(token);
        const convPath = isDirect
          ? `${graphBase}/me/conversations`
          : `${graphBase}/${encodeURIComponent(acc.accountId)}/conversations`;

        // Ensure Instagram account is subscribed to webhook fields once per runtime (best-effort)
        const subKey = `${acc.id}:${acc.accountId}`;
        if (!subscribedIgWebhookAccounts.has(subKey)) {
          subscribedIgWebhookAccounts.add(subKey);
          const subUrl = isDirect
            ? `${graphBase}/me/subscribed_apps`
            : `${graphBase}/${encodeURIComponent(acc.accountId)}/subscribed_apps`;
          axios
            .post(subUrl, null, {
              params: {
                subscribed_fields: 'messages,comments,messaging_postbacks,message_reactions',
                access_token: token,
              },
              timeout: 8_000,
            })
            .catch(() => {});
        }

        const threadLimit = isInitialConnect ? 8 : 10;
        const msgLimit = isInitialConnect ? 8 : 10;
        const threadMap = new Map<string, any>();
        const queryVariants: Array<{ params: Record<string, any>; fallbackOnly?: boolean }> = [
          {
            params: {
              platform: 'instagram',
              fields:
                `id,updated_time,participants,messages.limit(${msgLimit}){id,message,created_time,from,to,attachments{mime_type,image_data,video_data}}`,
              limit: threadLimit,
              access_token: token,
            },
          },
          {
            fallbackOnly: true,
            params: {
              platform: 'instagram',
              fields: `id,updated_time,participants,messages.limit(${msgLimit}){id,message,created_time,from,to}`,
              limit: threadLimit,
              access_token: token,
            },
          },
        ];

        let primaryError: any = null;
        let succeededAny = false;
        for (let qi = 0; qi < queryVariants.length; qi += 1) {
          if (queryVariants[qi].fallbackOnly && succeededAny) continue;
          try {
            const convRes = await axios.get(convPath, {
              params: queryVariants[qi].params,
              timeout: 15_000,
            });
            observeMetaResponseHeaders(convRes.headers);
            succeededAny = true;
            const list: any[] = Array.isArray(convRes.data?.data) ? convRes.data.data : [];
            for (const item of list) {
              if (item?.id && !threadMap.has(String(item.id))) {
                threadMap.set(String(item.id), item);
              }
            }
          } catch (qErr: any) {
            if (isMetaRateLimitError(qErr)) {
              noteMetaRateLimitHit();
              primaryError = qErr;
              break;
            }
            if (qi === 0) primaryError = qErr;
          }
        }
        if (primaryError && !succeededAny && threadMap.size === 0) {
          throw primaryError;
        }

        const threadList: any[] = Array.from(threadMap.values());
        result.details?.push({
          channel: 'INSTAGRAM',
          account: acc.name,
          threadsFound: threadList.length,
          hint:
            threadList.length === 0
              ? 'Meta mengembalikan 0 thread DM. Pastikan di Instagram HP: Pengaturan → Pesan dan balasan cerita → Kontrol pesan → Alat terhubung → Izinkan akses ke pesan = AKTIF.'
              : undefined,
        });

        for (const thread of threadList) {
          const threadId = String(thread.id || '');
          const participants: any[] = Array.isArray(thread.participants?.data)
            ? thread.participants.data
            : [];
          const rawMsgs: any[] = Array.isArray(thread.messages?.data)
            ? [...thread.messages.data].reverse()
            : [];
          const otherParticipant = participants.find(
            (p) =>
              String(p?.id || '') !== String(acc.accountId) &&
              String(p?.username || '').toLowerCase() !== acc.name.replace(/^@/, '').toLowerCase()
          );

          for (const m of rawMsgs) {
            const msgId = String(m?.id || '').trim();
            if (!msgId) continue;

            const dup = await db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(eq(chatMessages.externalMessageId, msgId))
              .limit(1);
            if (dup[0]) continue;

            const fromId = String(m?.from?.id || '');
            const fromUsername = String(m?.from?.username || '').trim();
            const fromName = String(m?.from?.name || '').trim();
            const isFromSelf =
              fromId === String(acc.accountId) ||
              (fromUsername && fromUsername.toLowerCase() === acc.name.replace(/^@/, '').toLowerCase());

            const text = String(m?.message || '').trim();
            const firstAtt = Array.isArray(m?.attachments?.data) ? m.attachments.data[0] : null;
            const mediaUrl =
              firstAtt?.image_data?.url || firstAtt?.video_data?.url || firstAtt?.file_url || null;
            const mediaType = firstAtt?.mime_type
              ? String(firstAtt.mime_type).startsWith('video/')
                ? 'video'
                : String(firstAtt.mime_type).startsWith('image/')
                ? 'image'
                : 'document'
              : mediaUrl
              ? 'image'
              : null;
            const displayBody = text || (mediaType ? `[${mediaType.toUpperCase()}]` : '');
            if (!displayBody) continue;

            const peerId = isFromSelf
              ? String(otherParticipant?.id || m?.to?.data?.[0]?.id || '')
              : fromId || String(otherParticipant?.id || '');
            if (!peerId || peerId === String(acc.accountId)) continue;

            const peerUsername = isFromSelf
              ? String(otherParticipant?.username || m?.to?.data?.[0]?.username || '').trim()
              : fromUsername || String(otherParticipant?.username || '').trim();
            const peerName = isFromSelf
              ? String(otherParticipant?.name || m?.to?.data?.[0]?.name || '').trim()
              : fromName || String(otherParticipant?.name || '').trim();

            const msgDate = m?.created_time ? new Date(m.created_time) : new Date();

            if (!isFromSelf) {
              await upsertInboundChannelMessage({
                channel: 'INSTAGRAM',
                channelAccountId: acc.id,
                externalSenderId: peerId,
                senderName: peerName || (peerUsername ? `@${peerUsername}` : null),
                senderHandle: peerUsername || null,
                externalMessageId: msgId,
                externalThreadId: threadId || null,
                body: displayBody,
                mediaUrl,
                mediaType,
                createdAt: msgDate,
                skipAutomation: Date.now() - msgDate.getTime() > 5 * 60 * 1000,
              });
              result.messagesSynced += 1;
            } else {
              // Record outbound echo sent from Instagram app so full DM history appears in CRM
              const echoRes = await upsertOutboundChannelEcho({
                channel: 'INSTAGRAM',
                channelAccountId: acc.id,
                externalPeerId: peerId,
                peerName: peerName || (peerUsername ? `@${peerUsername}` : null),
                peerHandle: peerUsername || null,
                externalMessageId: msgId,
                externalThreadId: threadId || null,
                body: displayBody,
                mediaUrl,
                mediaType,
                createdAt: msgDate,
              });
              if (echoRes.inserted) {
                result.messagesSynced += 1;
              }
            }
          }
        }

        // Sync recent Instagram post comments only on explicit manual sync (not initial connect or background)
        const lastCommentSync = lastIgCommentSyncAt.get(acc.id) || 0;
        const shouldSyncIgComments =
          isManual &&
          !isMetaRateLimited() &&
          Date.now() - lastCommentSync >= IG_COMMENT_BG_SYNC_MIN_INTERVAL_MS;
        if (shouldSyncIgComments) {
          lastIgCommentSyncAt.set(acc.id, Date.now());
          try {
            const selfHandle = acc.name.replace(/^@/, '').trim().toLowerCase();
            const mediaRes = await axios.get(`${graphBase}/${encodeURIComponent(acc.accountId)}/media`, {
              params: {
                fields: 'id,caption,comments{id,text,username,timestamp}',
                limit: 8,
                access_token: token,
              },
              timeout: 10_000,
            });
            observeMetaResponseHeaders(mediaRes.headers);
            for (const m of mediaRes.data?.data || []) {
              for (const c of m?.comments?.data || []) {
                const cid = String(c?.id || '').trim();
                const ctext = String(c?.text || '').trim();
                const cuser = String(c?.username || '').trim();
                if (!cid || !ctext) continue;
                if (cuser && selfHandle && cuser.toLowerCase() === selfHandle) continue;
                const dupComment = await db
                  .select({ id: socialComments.id })
                  .from(socialComments)
                  .where(
                    and(
                      eq(socialComments.companyId, companyId),
                      eq(socialComments.externalCommentId, cid)
                    )
                  )
                  .limit(1);
                if (!dupComment[0]) {
                  await db.insert(socialComments).values({
                    id: crypto.randomUUID(),
                    companyId,
                    channel: 'INSTAGRAM',
                    channelAccountId: acc.id,
                    postId: String(m.id),
                    postCaption: m.caption ? String(m.caption).slice(0, 160) : null,
                    externalCommentId: cid,
                    authorName: cuser || 'Instagram User',
                    authorHandle: cuser ? `@${cuser}` : null,
                    content: ctext,
                    status: 'PENDING',
                    createdAt: c.timestamp ? new Date(c.timestamp) : new Date(),
                  });
                  result.commentsSynced += 1;
                }
              }
            }
          } catch (commentErr: any) {
            if (isMetaRateLimitError(commentErr)) {
              noteMetaRateLimitHit();
            }
            // ignore if instagram_manage_comments is not granted on this token
          }
        }
      } else if (acc.channel === 'FACEBOOK') {
        const convRes = await axios.get(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(acc.accountId)}/conversations`,
          {
            params: {
              fields: 'id,updated_time,participants,messages.limit(15){id,message,created_time,from,to}',
              limit: 20,
              access_token: token,
            },
            timeout: 15_000,
          }
        );
        const threadList: any[] = Array.isArray(convRes.data?.data) ? convRes.data.data : [];
        for (const thread of threadList) {
          const threadId = String(thread.id || '');
          const rawMsgs: any[] = Array.isArray(thread.messages?.data)
            ? [...thread.messages.data].reverse()
            : [];
          for (const m of rawMsgs) {
            const msgId = String(m?.id || '').trim();
            const fromId = String(m?.from?.id || '');
            const text = String(m?.message || '').trim();
            if (!msgId || !fromId || !text || fromId === String(acc.accountId)) continue;
            const dup = await db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(eq(chatMessages.externalMessageId, msgId))
              .limit(1);
            if (dup[0]) continue;
            const msgDate = m?.created_time ? new Date(m.created_time) : new Date();
            await upsertInboundChannelMessage({
              channel: 'FACEBOOK',
              channelAccountId: acc.id,
              externalSenderId: fromId,
              senderName: m?.from?.name || null,
              externalMessageId: msgId,
              externalThreadId: threadId || null,
              body: text,
              createdAt: msgDate,
              skipAutomation: Date.now() - msgDate.getTime() > 5 * 60 * 1000,
            });
            result.messagesSynced += 1;
          }
        }
      } else if (acc.channel === 'THREADS') {
        // Threads Graph API does not expose private DMs; sync public replies on user's Threads posts into CRM Inbox & Comments
        const threadsRes = await axios.get(
          `https://graph.threads.net/v1.0/${encodeURIComponent(acc.accountId)}/threads`,
          {
            params: {
              fields: 'id,text,timestamp,username',
              limit: 10,
              access_token: token,
            },
            timeout: 12_000,
          }
        );
        const posts: any[] = Array.isArray(threadsRes.data?.data) ? threadsRes.data.data : [];
        for (const post of posts) {
          try {
            const repRes = await axios.get(
              `https://graph.threads.net/v1.0/${encodeURIComponent(post.id)}/replies`,
              {
                params: {
                  fields: 'id,text,username,timestamp,replied_to',
                  access_token: token,
                },
                timeout: 12_000,
              }
            );
            const replies: any[] = Array.isArray(repRes.data?.data) ? repRes.data.data : [];
            const selfHandle = acc.name.replace(/^@/, '').toLowerCase();
            for (const rep of replies) {
              const repId = String(rep?.id || '').trim();
              const repText = String(rep?.text || '').trim();
              const repUser = String(rep?.username || '').trim();
              if (!repId || !repText) continue;
              if (repUser && repUser.toLowerCase() === selfHandle) continue;

              const repDate = rep?.timestamp ? new Date(rep.timestamp) : new Date();

              // 1. Upsert into Inbox CRM so replies appear in Live Chat
              const dupMsg = await db
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(eq(chatMessages.externalMessageId, repId))
                .limit(1);
              if (!dupMsg[0]) {
                await upsertInboundChannelMessage({
                  channel: 'THREADS',
                  channelAccountId: acc.id,
                  externalSenderId: repUser || repId,
                  senderName: repUser ? `@${repUser}` : 'Threads User',
                  senderHandle: repUser || null,
                  externalMessageId: repId,
                  externalThreadId: repId,
                  contextTitle: post.text ? `Balasan Threads: ${String(post.text).slice(0, 60)}` : 'Balasan Threads',
                  body: repText,
                  createdAt: repDate,
                  skipAutomation: Date.now() - repDate.getTime() > 5 * 60 * 1000,
                });
                result.messagesSynced += 1;
              }

              // 2. Also ensure it appears in Comments tab
              const dupComment = await db
                .select({ id: socialComments.id })
                .from(socialComments)
                .where(
                  and(
                    eq(socialComments.companyId, companyId),
                    eq(socialComments.externalCommentId, repId)
                  )
                )
                .limit(1);
              if (!dupComment[0]) {
                await db.insert(socialComments).values({
                  id: crypto.randomUUID(),
                  companyId,
                  channel: 'THREADS',
                  channelAccountId: acc.id,
                  postId: String(post.id),
                  postCaption: post.text ? String(post.text).slice(0, 160) : null,
                  externalCommentId: repId,
                  authorName: repUser || 'Threads User',
                  authorHandle: repUser ? `@${repUser}` : null,
                  content: repText,
                  status: 'PENDING',
                  createdAt: repDate,
                });
                result.commentsSynced += 1;
              }
            }
          } catch (repErr: any) {
            const msg = repErr?.response?.data?.error?.message || repErr?.message || '';
            if (msg && !result.errors.some((e) => e.includes(acc.name))) {
              result.errors.push(`${acc.name}: ${msg}`);
            }
          }
        }
      }
    } catch (err: any) {
      if (isMetaRateLimitError(err)) {
        noteMetaRateLimitHit();
      }
      result.errors.push(`${acc.name}: ${err?.response?.data?.error?.message || err?.message || 'Sync error'}`);
    }
  }

  return result;
}

let omniBgSyncTimer: NodeJS.Timeout | null = null;
let omniBgSyncRunning = false;

export function startOmnichannelBackgroundSyncMonitor(): void {
  if (omniBgSyncTimer) return;
  omniBgSyncTimer = setInterval(async () => {
    if (omniBgSyncRunning) return;
    omniBgSyncRunning = true;
    try {
      const companyIds = await listActiveCompanyIds();
      for (const cid of companyIds) {
        await runWithCompany(cid, () => syncCompanyOmnichannelMessages(cid, { manual: false })).catch(() => null);
      }
    } catch {
      // ignore transient poll errors
    } finally {
      omniBgSyncRunning = false;
    }
  }, DEFAULT_BG_SYNC_INTERVAL_MS);
}
