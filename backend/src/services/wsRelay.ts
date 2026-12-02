import crypto from 'crypto';
import type { IncomingMessage, Server as HttpServer } from 'http';
import type { Duplex } from 'stream';
import { getCurrentAuthUser } from '../routes/auth';
import { callService } from './call.service';
import { db } from '../db';
import { callSessions } from '../db/schema';
import { getActiveCompanyId } from './tenantContext';
import { and, eq } from 'drizzle-orm';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  consumedBytes: number;
}

/**
 * Decodes one RFC 6455 WebSocket frame from the front of a TCP chunk buffer.
 * Returns null when more bytes are needed.
 */
export function decodeWsFrame(buf: Buffer): ParsedWsFrame | null {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let payloadLen = b1 & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buf.length < offset + 2) return null;
    payloadLen = buf.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buf.length < offset + 8) return null;
    const high = buf.readUInt32BE(offset);
    const low = buf.readUInt32BE(offset + 4);
    payloadLen = high * 0x100000000 + low;
    offset += 8;
  }

  if (payloadLen > MAX_FRAME_BYTES) {
    throw new Error('WebSocket payload exceeds limit');
  }

  const maskOffset = offset;
  if (masked) {
    offset += 4;
  }
  const totalLen = offset + payloadLen;
  if (buf.length < totalLen) return null;

  const payload = Buffer.allocUnsafe(payloadLen);
  buf.copy(payload, 0, offset, totalLen);

  if (masked) {
    for (let i = 0; i < payloadLen; i += 1) {
      payload[i] ^= buf[maskOffset + (i % 4)];
    }
  }

  return { fin, opcode, payload, consumedBytes: totalLen };
}

/**
 * Encodes an unmasked server-to-client RFC 6455 WebSocket frame.
 */
export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len <= 65535) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    out.writeUInt32BE(len >>> 0, 6);
  }
  if (len > 0) {
    payload.copy(out, headerLen);
  }
  return out;
}

/**
 * Stamps sender participantId onto an inbound binary media packet:
 * Inbound packet: [1B kind][payload...]
 * Outbound packet: [1B kind][1B pidLen][pidUtf8...][payload...]
 */
export function stampBinaryRelayPacket(participantId: string, inbound: Buffer): Buffer | null {
  if (!inbound || inbound.length < 2) return null;
  const pidBuf = Buffer.from(participantId.slice(0, 120), 'utf8');
  const out = Buffer.allocUnsafe(2 + pidBuf.length + (inbound.length - 1));
  out[0] = inbound[0];
  out[1] = pidBuf.length;
  pidBuf.copy(out, 2);
  inbound.copy(out, 2 + pidBuf.length, 1);
  return out;
}

interface RelayPeerSocket {
  callId: string;
  participantId: string;
  role: 'agent' | 'guest';
  socket: Duplex;
}

const rooms = new Map<string, Set<RelayPeerSocket>>();

function addPeerToRoom(peer: RelayPeerSocket) {
  let set = rooms.get(peer.callId);
  if (!set) {
    set = new Set();
    rooms.set(peer.callId, set);
  }
  // Replace stale socket with same participantId cleanly
  for (const existing of Array.from(set)) {
    if (existing.participantId === peer.participantId) {
      try {
        existing.socket.destroy();
      } catch {
        // ignore
      }
      set.delete(existing);
    }
  }
  set.add(peer);
}

function removePeerFromRoom(peer: RelayPeerSocket) {
  const set = rooms.get(peer.callId);
  if (!set) return;
  set.delete(peer);
  if (set.size === 0) {
    rooms.delete(peer.callId);
  }
}

function broadcastToOthers(sender: RelayPeerSocket, opcode: number, payload: Buffer) {
  const set = rooms.get(sender.callId);
  if (!set) return;
  const frame = encodeWsFrame(opcode, payload);
  for (const peer of set) {
    if (peer === sender || peer.socket.destroyed || !peer.socket.writable) continue;
    try {
      peer.socket.write(frame);
    } catch {
      // ignore closed peer
    }
  }
}

function sendControlJson(peer: RelayPeerSocket, data: Record<string, unknown>) {
  if (peer.socket.destroyed || !peer.socket.writable) return;
  try {
    peer.socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(data), 'utf8')));
  } catch {
    // ignore
  }
}

async function authorizeUpgradeRequest(
  req: IncomingMessage,
  url: URL
): Promise<{ callId: string; participantId: string; role: 'agent' | 'guest' } | null> {
  const token = String(url.searchParams.get('token') || '').trim();
  const callIdParam = String(url.searchParams.get('callId') || '').trim();
  const rawPid = String(url.searchParams.get('participantId') || '').trim();

  if (token) {
    const found = await callService.findCallIdByGuestToken(token);
    if (!found) return null;
    return {
      callId: found.id,
      participantId: rawPid || 'guest',
      role: 'guest',
    };
  }

  if (callIdParam) {
    const authUser = await getCurrentAuthUser({ headers: req.headers } as any);
    if (!authUser) return null;
    const companyId = getActiveCompanyId(authUser.companyId);
    const [row] = await db
      .select({ id: callSessions.id })
      .from(callSessions)
      .where(
        and(eq(callSessions.id, callIdParam), eq(callSessions.companyId, companyId))
      )
      .limit(1);
    if (!row) return null;
    return {
      callId: row.id,
      participantId: rawPid || 'agent',
      role: 'agent',
    };
  }

  return null;
}

export function attachCallWebSocketRelay(server: HttpServer) {
  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const host = req.headers.host || 'localhost';
      const parsedUrl = new URL(req.url || '/', `http://${host}`);
      const cleanPath = parsedUrl.pathname.replace(/^\/app\/[^/]+/, '');
      if (cleanPath !== '/api/calls/ws' && cleanPath !== '/api/public/calls/ws') {
        return;
      }

      const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
      if (!wsKey) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      const auth = await authorizeUpgradeRequest(req, parsedUrl);
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n')
      );

      const peer: RelayPeerSocket = {
        callId: auth.callId,
        participantId: auth.participantId,
        role: auth.role,
        socket,
      };
      addPeerToRoom(peer);

      const existingPeers = Array.from(rooms.get(auth.callId) || [])
        .filter((p) => p.participantId !== peer.participantId)
        .map((p) => p.participantId);

      sendControlJson(peer, {
        kind: 'relay_connected',
        callId: auth.callId,
        participantId: peer.participantId,
        peers: existingPeers,
      });

      broadcastToOthers(
        peer,
        0x1,
        Buffer.from(
          JSON.stringify({
            kind: 'relay_peer_joined',
            participantId: peer.participantId,
            role: peer.role,
          }),
          'utf8'
        )
      );

      let buffer: Buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let fragOpcode = 0;
      let fragChunks: Buffer[] = [];

      const heartbeat = setInterval(() => {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
          } catch {
            // ignore
          }
        }
      }, 20_000);

      const cleanup = () => {
        clearInterval(heartbeat);
        removePeerFromRoom(peer);
        broadcastToOthers(
          peer,
          0x1,
          Buffer.from(
            JSON.stringify({
              kind: 'relay_peer_left',
              participantId: peer.participantId,
            }),
            'utf8'
          )
        );
      };

      socket.on('close', cleanup);
      socket.on('error', cleanup);
      socket.on('data', (chunk: Buffer) => {
        buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
        try {
          while (buffer.length >= 2) {
            const frame = decodeWsFrame(buffer);
            if (!frame) break;
            buffer = buffer.subarray(frame.consumedBytes);

            if (frame.opcode === 0x8) {
              socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
              return;
            }
            if (frame.opcode === 0x9) {
              socket.write(encodeWsFrame(0xa, frame.payload));
              continue;
            }
            if (frame.opcode === 0xa) {
              continue;
            }

            let effectiveOpcode = frame.opcode;
            let payload = frame.payload;
            if (!frame.fin || frame.opcode === 0x0) {
              if (frame.opcode !== 0x0) {
                fragOpcode = frame.opcode;
                fragChunks = [frame.payload];
              } else {
                fragChunks.push(frame.payload);
              }
              if (!frame.fin) continue;
              effectiveOpcode = fragOpcode;
              payload = Buffer.concat(fragChunks);
              fragChunks = [];
              fragOpcode = 0;
            }

            if (effectiveOpcode === 0x2) {
              const stamped = stampBinaryRelayPacket(peer.participantId, payload);
              if (stamped) {
                broadcastToOthers(peer, 0x2, stamped);
              }
            } else if (effectiveOpcode === 0x1) {
              try {
                const msg = JSON.parse(payload.toString('utf8'));
                if (msg && msg.kind !== 'ping') {
                  broadcastToOthers(
                    peer,
                    0x1,
                    Buffer.from(
                      JSON.stringify({
                        ...msg,
                        fromParticipantId: peer.participantId,
                      }),
                      'utf8'
                    )
                  );
                }
              } catch {
                // Ignore malformed control packet
              }
            }
          }
        } catch {
          socket.destroy();
        }
      });
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });
}
