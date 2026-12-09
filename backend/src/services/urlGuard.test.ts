import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateOrReservedIp, assertSafeExternalUrl } from './urlGuard';

test('isPrivateOrReservedIp menandai alamat privat/reserved', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateOrReservedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateOrReservedIp(ip), false, ip);
  }
});

test('assertSafeExternalUrl menolak skema, localhost, dan IP privat', async () => {
  await assert.rejects(() => assertSafeExternalUrl('file:///etc/passwd'));
  await assert.rejects(() => assertSafeExternalUrl('http://localhost:3000/x'));
  await assert.rejects(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data'));
  await assert.rejects(() => assertSafeExternalUrl('http://[::1]/'));
  await assert.rejects(() => assertSafeExternalUrl('bukan url'));
  const u = await assertSafeExternalUrl('https://8.8.8.8/hook');
  assert.equal(u.hostname, '8.8.8.8');
});
