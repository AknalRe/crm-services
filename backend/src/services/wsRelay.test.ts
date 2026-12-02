import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeWsFrame,
  encodeWsFrame,
  stampBinaryRelayPacket,
} from './wsRelay';

test('RFC 6455 WebSocket frame encoder/decoder round-trips masked client and unmasked server frames', () => {
  const payload = Buffer.from([1, 10, 20, 30, 40]);
  const encoded = encodeWsFrame(0x2, payload);
  const decoded = decodeWsFrame(encoded);

  assert.ok(decoded);
  assert.equal(decoded!.fin, true);
  assert.equal(decoded!.opcode, 0x2);
  assert.deepEqual(decoded!.payload, payload);

  // Build masked client frame
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const text = Buffer.from(JSON.stringify({ kind: 'relay_ready' }), 'utf8');
  const maskedFrame = Buffer.allocUnsafe(2 + 4 + text.length);
  maskedFrame[0] = 0x81; // FIN + text
  maskedFrame[1] = 0x80 | text.length;
  mask.copy(maskedFrame, 2);
  for (let i = 0; i < text.length; i += 1) {
    maskedFrame[6 + i] = text[i] ^ mask[i % 4];
  }

  const parsedClient = decodeWsFrame(maskedFrame);
  assert.ok(parsedClient);
  assert.equal(parsedClient!.opcode, 0x1);
  assert.equal(parsedClient!.payload.toString('utf8'), text.toString('utf8'));
});

test('stampBinaryRelayPacket embeds participantId cleanly in binary audio/video relay packet', () => {
  const inbound = Buffer.from([2, 0xaa, 0xbb, 0xcc]);
  const stamped = stampBinaryRelayPacket('guest_123', inbound);
  assert.ok(stamped);

  assert.equal(stamped![0], 2);
  const pidLen = stamped![1];
  const pid = stamped!.subarray(2, 2 + pidLen).toString('utf8');
  const data = stamped!.subarray(2 + pidLen);
  assert.equal(pid, 'guest_123');
  assert.deepEqual(data, Buffer.from([0xaa, 0xbb, 0xcc]));
});
