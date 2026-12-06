import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { callService, callSignalHub, CallMediaType } from '../services/call.service';

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export default async function publicCallsRouter(fastify: FastifyInstance) {
  // Clean OpenGraph HTML link preview for WhatsApp / Telegram crawlers on /call?token=...
  fastify.get(
    '/preview',
    async (req: FastifyRequest<{ Querystring: { token?: string } }>, reply: FastifyReply) => {
      const token = String(req.query?.token || '').trim();
      let title = 'Ruang Panggilan Layanan Pelanggan';
      let description = 'Klik tautan ini untuk langsung terhubung dengan tim layanan pelanggan kami.';

      if (token) {
        try {
          const info = await callService.getPublicCallByToken(token);
          const typeLabel = info.mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara';
          title = `${typeLabel} - ${info.brandName}`;
          description = `Undangan ${typeLabel.toLowerCase()} dengan ${info.agentName} (${info.brandName}). Klik tautan ini untuk langsung bergabung.`;
        } catch {
          // Keep clean fallback preview metadata
        }
      }

      const safeTitle = escapeHtml(title);
      const safeDesc = escapeHtml(description);
      const html = `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
</head>
<body>
  <h1>${safeTitle}</h1>
  <p>${safeDesc}</p>
</body>
</html>`;
      reply.header('Content-Type', 'text/html; charset=utf-8');
      return reply.send(html);
    }
  );

  // Public call metadata for customer pre-join screen (/call?token=...)
  fastify.get<{ Params: { token: string } }>('/:token', async (req, reply) => {
    try {
      const data = await callService.getPublicCallByToken(req.params.token);
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Public SSE stream so guest browser receives WebRTC SDP/ICE and status from CS/other peers in real time
  fastify.get<{ Params: { token: string }; Querystring: { participantId?: string } }>(
    '/:token/events',
    async (req, reply) => {
      const found = await callService.findCallIdByGuestToken(req.params.token);
      if (!found) {
        return reply.status(404).send({ success: false, error: 'Ruang panggilan tidak ditemukan.' });
      }

      const participantId = String(req.query?.participantId || '').trim() || undefined;

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const send = (eventName: string, data: unknown) => {
        if (raw.writableEnded) return;
        raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      send('connected', { callId: found.id, participantId, timestamp: new Date().toISOString() });

      const unsubscribe = callSignalHub.subscribeGuest(
        found.id,
        (signal) => {
          send('signal', signal);
        },
        true,
        participantId
      );

      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(': ping\n\n');
        }
      }, 20_000);

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      req.raw.on('close', cleanup);
      req.raw.on('error', cleanup);
    }
  );

  // Customer clicked "Gabung Panggilan" on mobile/desktop browser
  fastify.post<{
    Params: { token: string };
    Body: { participantId?: string; displayName?: string };
  }>('/:token/join', async (req, reply) => {
    try {
      const data = await callService.guestJoinCall(req.params.token, {
        participantId: req.body?.participantId,
        displayName: req.body?.displayName,
      });
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Customer relays WebRTC offer/answer/ICE or media state to CS/other peers
  fastify.post<{
    Params: { token: string };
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
  }>('/:token/signal', async (req, reply) => {
    try {
      const kind = req.body?.kind;
      if (
        !kind ||
        !['offer', 'answer', 'ice', 'renegotiate', 'participant_state'].includes(kind)
      ) {
        return reply.status(400).send({ success: false, error: 'Tipe sinyal panggilan tidak valid' });
      }
      const data = await callService.relayGuestSignal({
        token: req.params.token,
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
  });

  // Customer hangs up / leaves room (note: sendBeacon may send text/plain JSON)
  fastify.post<{
    Params: { token: string };
    Body?: { participantId?: string } | string;
    Querystring?: { participantId?: string };
  }>('/:token/leave', async (req, reply) => {
    try {
      let participantId = req.query?.participantId;
      if (!participantId && req.body) {
        if (typeof req.body === 'string') {
          try {
            const parsed = JSON.parse(req.body);
            participantId = parsed?.participantId;
          } catch {
            // ignore
          }
        } else if (typeof req.body === 'object') {
          participantId = req.body.participantId;
        }
      }
      const data = await callService.guestLeaveCall(req.params.token, participantId);
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Customer declines the call from the pre-join screen
  fastify.post<{ Params: { token: string } }>('/:token/reject', async (req, reply) => {
    try {
      const data = await callService.guestRejectCall(req.params.token);
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Customer submits experience rating after the call
  fastify.post<{
    Params: { token: string };
    Body: { rating?: number; criteriaScores?: Record<string, number>; comment?: string };
  }>(
    '/:token/feedback',
    async (req, reply) => {
      try {
        const data = await callService.submitGuestFeedback({
          token: req.params.token,
          rating: req.body?.rating !== undefined ? Number(req.body.rating) : undefined,
          criteriaScores: req.body?.criteriaScores,
          comment: req.body?.comment,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );
}
