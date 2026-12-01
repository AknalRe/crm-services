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

  // Public SSE stream so guest browser receives WebRTC SDP/ICE and status from CS in real time
  fastify.get<{ Params: { token: string } }>('/:token/events', async (req, reply) => {
    const found = await callService.findCallIdByGuestToken(req.params.token);
    if (!found) {
      return reply.status(404).send({ success: false, error: 'Ruang panggilan tidak ditemukan.' });
    }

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

    send('connected', { callId: found.id, timestamp: new Date().toISOString() });

    const unsubscribe = callSignalHub.subscribeGuest(
      found.id,
      (signal) => {
        send('signal', signal);
      },
      true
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
  });

  // Customer clicked "Gabung Panggilan" on mobile/desktop browser
  fastify.post<{ Params: { token: string } }>('/:token/join', async (req, reply) => {
    try {
      const data = await callService.guestJoinCall(req.params.token);
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Customer relays WebRTC offer/answer/ICE to CS browser
  fastify.post<{
    Params: { token: string };
    Body: {
      kind: 'offer' | 'answer' | 'ice' | 'renegotiate';
      sdp?: string;
      candidate?: Record<string, unknown>;
      mediaType?: CallMediaType;
    };
  }>('/:token/signal', async (req, reply) => {
    try {
      const kind = req.body?.kind;
      if (!kind || !['offer', 'answer', 'ice', 'renegotiate'].includes(kind)) {
        return reply.status(400).send({ success: false, error: 'Tipe sinyal panggilan tidak valid' });
      }
      const data = await callService.relayGuestSignal({
        token: req.params.token,
        signal: {
          kind,
          sdp: req.body?.sdp,
          candidate: req.body?.candidate,
          mediaType: req.body?.mediaType,
        },
      });
      return reply.send({ success: true, data });
    } catch (err: any) {
      return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
    }
  });

  // Customer hangs up
  fastify.post<{ Params: { token: string } }>('/:token/leave', async (req, reply) => {
    try {
      const data = await callService.guestLeaveCall(req.params.token);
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
  fastify.post<{ Params: { token: string }; Body: { rating?: number; comment?: string } }>(
    '/:token/feedback',
    async (req, reply) => {
      try {
        const data = await callService.submitGuestFeedback({
          token: req.params.token,
          rating: Number(req.body?.rating),
          comment: req.body?.comment,
        });
        return reply.send({ success: true, data });
      } catch (err: any) {
        return reply.status(err?.statusCode || 500).send({ success: false, error: err.message });
      }
    }
  );
}
