import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { callService, CallMediaType, CallProvider } from '../services/call.service';
import { getCurrentAuthUser, getRequestCompanyId, requirePermission } from './auth';
import { resolveRequestPublicBase } from './waha';

export default async function callsRouter(fastify: FastifyInstance) {
  // Allow binary audio/video recording uploads up to server bodyLimit without base64 bloat
  for (const mediaMime of [
    'video/webm',
    'audio/webm',
    'audio/ogg',
    'video/mp4',
    'audio/mp4',
    'application/octet-stream',
  ]) {
    fastify.addContentTypeParser(mediaMime, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }

  // Get call settings for current company
  fastify.get(
    '/config',
    { preHandler: requirePermission('settings', 'conversations') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const data = await callService.getCallConfig(companyId);
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Update call settings for current company
  fastify.put<{ Body: Record<string, unknown> }>(
    '/config',
    { preHandler: requirePermission('settings.edit') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const data = await callService.saveCallConfig(req.body || {}, companyId);
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Get channel-adapted call capabilities for a specific conversation
  fastify.get<{ Params: { conversationId: string } }>(
    '/capabilities/:conversationId',
    { preHandler: requirePermission('conversations') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        void callService.rememberPublicBaseUrl(resolveRequestPublicBase(req), companyId);
        const data = await callService.getConversationCapabilities(req.params.conversationId, companyId);
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // List active/ringing calls for current workspace
  fastify.get(
    '/active',
    { preHandler: requirePermission('conversations') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const data = await callService.listActiveCalls(companyId);
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // List call history (optional conversationId filter)
  fastify.get<{ Querystring: { conversationId?: string; limit?: string } }>(
    '/history',
    { preHandler: requirePermission('conversations') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const limit = req.query.limit ? Number.parseInt(req.query.limit, 10) : 30;
        const data = await callService.listCallHistory({
          companyId,
          conversationId: req.query.conversationId || undefined,
          limit: Number.isFinite(limit) ? limit : 30,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Meta Cloud API: request outbound call permission from customer
  fastify.post<{ Body: { conversationId: string; customMessage?: string } }>(
    '/request-permission',
    { preHandler: requirePermission('conversations.reply', 'conversations.manage') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const conversationId = String(req.body?.conversationId || '').trim();
        if (!conversationId) {
          return reply.status(400).send({ success: false, error: 'conversationId wajib diisi' });
        }
        const data = await callService.requestMetaCallPermission({
          companyId,
          conversationId,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          customMessage: req.body?.customMessage,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({
          success: false,
          code: err?.code,
          error: err.message,
        });
      }
    }
  );

  // Start outbound voice or video call adapted to the conversation channel
  fastify.post<{
    Body: {
      conversationId: string;
      mediaType?: CallMediaType;
      mode?: 'AUTO' | CallProvider;
      sdpOffer?: string;
      clientBaseUrl?: string;
    };
  }>(
    '/outbound',
    { preHandler: requirePermission('conversations.reply', 'conversations.manage') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const conversationId = String(req.body?.conversationId || '').trim();
        if (!conversationId) {
          return reply.status(400).send({ success: false, error: 'conversationId wajib diisi' });
        }
        const mediaType: CallMediaType =
          String(req.body?.mediaType || 'VOICE').toUpperCase() === 'VIDEO' ? 'VIDEO' : 'VOICE';
        const data = await callService.startOutboundCall({
          companyId,
          conversationId,
          mediaType,
          mode: req.body?.mode || 'AUTO',
          sdpOffer: req.body?.sdpOffer,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          publicBaseUrl: resolveRequestPublicBase(req),
          clientBaseUrl: req.body?.clientBaseUrl,
        });
        return reply.status(201).send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({
          success: false,
          code: err?.code,
          permissionStatus: err?.permissionStatus,
          error: err.message,
        });
      }
    }
  );

  // Submit SDP Offer for Meta Cloud API outbound native voice call
  fastify.post<{ Params: { id: string }; Body: { sdpOffer: string } }>(
    '/:id/sdp-offer',
    { preHandler: requirePermission('conversations.reply', 'conversations.manage') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const sdpOffer = String(req.body?.sdpOffer || '').trim();
        if (!sdpOffer) {
          return reply.status(400).send({ success: false, error: 'sdpOffer wajib diisi' });
        }
        const data = await callService.submitMetaOutboundSdpOffer({
          callId: req.params.id,
          companyId,
          sdpOffer,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Accept an incoming call (Meta Cloud API native or WebRTC room)
  fastify.post<{ Params: { id: string }; Body: { sdpAnswer?: string } }>(
    '/:id/accept',
    { preHandler: requirePermission('conversations', 'conversations.reply') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const data = await callService.acceptCall({
          callId: req.params.id,
          companyId,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          sdpAnswer: req.body?.sdpAnswer,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Reject an incoming call
  fastify.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/:id/reject',
    { preHandler: requirePermission('conversations', 'conversations.reply') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const data = await callService.rejectCall({
          callId: req.params.id,
          companyId,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          reason: req.body?.reason,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // End an active/ringing call
  fastify.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/:id/end',
    { preHandler: requirePermission('conversations', 'conversations.reply') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const data = await callService.endCall({
          callId: req.params.id,
          companyId,
          from: 'agent',
          reason: req.body?.reason || 'completed',
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Rejoin an ongoing call session after browser reload and request fresh WebRTC handshake
  fastify.post<{ Params: { id: string }; Body: { participantId?: string } }>(
    '/:id/rejoin',
    { preHandler: requirePermission('conversations', 'conversations.reply') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const data = await callService.rejoinAgentCall({
          callId: req.params.id,
          companyId,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          participantId: req.body?.participantId || null,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Relay WebRTC signaling (offer, answer, ice, participant_state) from CS browser to guest browser
  fastify.post<{
    Params: { id: string };
    Body: {
      kind: 'offer' | 'answer' | 'ice' | 'renegotiate' | 'participant_state';
      sdp?: string;
      candidate?: Record<string, unknown>;
      mediaType?: CallMediaType;
      fromParticipantId?: string;
      toParticipantId?: string;
      muted?: boolean;
      videoEnabled?: boolean;
      screenSharing?: boolean;
    };
  }>(
    '/:id/signal',
    { preHandler: requirePermission('conversations', 'conversations.reply') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const kind = req.body?.kind;
        if (
          !kind ||
          !['offer', 'answer', 'ice', 'renegotiate', 'participant_state'].includes(kind)
        ) {
          return reply.status(400).send({ success: false, error: 'Tipe sinyal WebRTC tidak valid' });
        }
        const data = await callService.relayAgentSignal({
          callId: req.params.id,
          companyId,
          agentName: user?.name || 'CS',
          signal: {
            kind,
            sdp: req.body?.sdp,
            candidate: req.body?.candidate,
            mediaType: req.body?.mediaType,
            fromParticipantId: req.body?.fromParticipantId,
            toParticipantId: req.body?.toParticipantId,
            muted: req.body?.muted,
            videoEnabled: req.body?.videoEnabled,
            screenSharing: req.body?.screenSharing,
          },
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );

  // Upload call or video call recording from CRM agent side -> stored as media asset + conversation timeline
  fastify.post<{
    Params: { id: string };
    Querystring: { durationSec?: string; mediaKind?: string; fileName?: string; mimeType?: string };
    Body:
      | Buffer
      | {
          base64?: string;
          mimeType?: string;
          fileName?: string;
          durationSec?: number;
          mediaKind?: 'audio' | 'video';
        };
  }>(
    '/:id/recording',
    { preHandler: requirePermission('conversations.reply', 'conversations.manage') },
    async (req, reply) => {
      try {
        const companyId = getRequestCompanyId(req);
        const user = await getCurrentAuthUser(req);
        const rawBody = req.body;
        const headerMime = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();

        if (Buffer.isBuffer(rawBody)) {
          const durationSec = Number.parseFloat(String(req.query?.durationSec || '0')) || 0;
          const mediaKind: 'audio' | 'video' =
            req.query?.mediaKind === 'video' || headerMime.startsWith('video/')
              ? 'video'
              : 'audio';
          const data = await callService.saveCallRecording({
            callId: req.params.id,
            companyId,
            agentId: user?.id || null,
            agentName: user?.name || 'CS',
            buffer: rawBody,
            mimeType: req.query?.mimeType || headerMime || undefined,
            fileName: req.query?.fileName,
            durationSec,
            mediaKind,
          });
          return reply.status(201).send({ success: true, data });
        }

        const bodyObj = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<
          string,
          any
        >;
        if (!bodyObj.base64) {
          return reply.status(400).send({
            success: false,
            error: 'Data rekaman panggilan kosong atau format unggahan tidak didukung.',
          });
        }
        const data = await callService.saveCallRecording({
          callId: req.params.id,
          companyId,
          agentId: user?.id || null,
          agentName: user?.name || 'CS',
          base64: String(bodyObj.base64),
          mimeType: bodyObj.mimeType,
          fileName: bodyObj.fileName,
          durationSec: Number(bodyObj.durationSec || 0),
          mediaKind: bodyObj.mediaKind === 'video' ? 'video' : 'audio',
        });
        return reply.status(201).send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );
}
