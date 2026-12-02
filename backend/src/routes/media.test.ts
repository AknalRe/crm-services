import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { AuthUserSession } from './auth';
import conversationsRouter from './conversations';
import mediaRouter, {
  buildContentDisposition,
  createSignedMediaFetchUrl,
  signMediaAccessToken,
  verifyMediaAccessToken,
} from './media';

const SAMPLE_SESSION: AuthUserSession = {
  id: 'agent-1',
  name: 'CS Uji',
  email: 'cs@example.com',
  role: 'AGENT',
  permissions: ['conversations'],
  companyId: 'default',
};

test('mediaRouter blocks unauthenticated requests to /files and /profiles and permits authenticated or valid signed tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-media-auth-test-'));
  const profilesDir = path.join(tmpDir, 'profiles');
  fs.mkdirSync(profilesDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'asset-a.txt'), 'hello-crm-media', 'utf-8');
  fs.writeFileSync(path.join(tmpDir, 'asset-b.txt'), 'secret-other-file', 'utf-8');
  fs.writeFileSync(path.join(profilesDir, 'avatar.jpg'), 'fake-jpeg-bytes', 'utf-8');

  const signingSecret = 'unit-test-signing-secret-0123456789abcdef';

  try {
    const anonApp = Fastify();
    await anonApp.register(mediaRouter, {
      prefix: '/api/media',
      uploadsDir: tmpDir,
      resolveAuthUser: async () => null,
      resolveSigningSecret: async () => signingSecret,
    });
    await anonApp.register(conversationsRouter, { prefix: '/api/conversations' });

    // Unauthenticated /files access must return 401 (both existing and missing files)
    const anonFile = await anonApp.inject({ method: 'GET', url: '/api/media/files/asset-a.txt' });
    assert.equal(anonFile.statusCode, 401);
    assert.equal(anonFile.headers['cache-control'], 'no-store');

    const anonMissing = await anonApp.inject({ method: 'GET', url: '/api/media/files/does-not-exist.txt' });
    assert.equal(anonMissing.statusCode, 401);

    // Unauthenticated /profiles access must return 401
    const anonProfile = await anonApp.inject({ method: 'GET', url: '/api/media/profiles/avatar.jpg' });
    assert.equal(anonProfile.statusCode, 401);
    assert.equal(anonProfile.headers['cache-control'], 'no-store');

    // Unauthenticated /conversations/media-proxy must return 401
    const anonProxy = await anonApp.inject({
      method: 'GET',
      url: '/api/conversations/media-proxy?url=https%3A%2F%2Fexample.com%2Fimg.jpg',
    });
    assert.equal(anonProxy.statusCode, 401);

    // Tampered token must fail
    const badTokRes = await anonApp.inject({
      method: 'GET',
      url: '/api/media/files/asset-a.txt?m_tok=9999999999.bad-signature',
    });
    assert.equal(badTokRes.statusCode, 401);

    // Token minted for asset-b must NOT grant access to asset-a
    const tokenForB = signMediaAccessToken('asset-b.txt', signingSecret, 300);
    const wrongFileRes = await anonApp.inject({
      method: 'GET',
      url: `/api/media/files/asset-a.txt?m_tok=${encodeURIComponent(tokenForB)}`,
    });
    assert.equal(wrongFileRes.statusCode, 401);

    // Expired token must fail
    const expiredExp = Math.floor(Date.now() / 1000) - 60;
    const expiredSig = crypto
      .createHmac('sha256', signingSecret)
      .update(`asset-a.txt:${expiredExp}`)
      .digest('base64url');
    const expiredRes = await anonApp.inject({
      method: 'GET',
      url: `/api/media/files/asset-a.txt?m_tok=${encodeURIComponent(`${expiredExp}.${expiredSig}`)}`,
    });
    assert.equal(expiredRes.statusCode, 401);

    // Valid signed fetch URL grants access without cookie and marks response private, no-store
    const signedUrl = await createSignedMediaFetchUrl(
      'https://panel.reneo.my.id/app/reneo-crm/api/media/files/asset-a.txt',
      600,
      signingSecret
    );
    const signedParsed = new URL(signedUrl);
    assert.ok(signedParsed.searchParams.get('m_tok'));
    assert.equal(
      verifyMediaAccessToken('asset-a.txt', signedParsed.searchParams.get('m_tok')!, signingSecret),
      true
    );

    const validTokRes = await anonApp.inject({
      method: 'GET',
      url: `/api/media/files/asset-a.txt?m_tok=${encodeURIComponent(signedParsed.searchParams.get('m_tok')!)}`,
    });
    assert.equal(validTokRes.statusCode, 200);
    assert.equal(validTokRes.body, 'hello-crm-media');
    assert.equal(validTokRes.headers['cache-control'], 'private, no-store');

    await anonApp.close();

    // Authenticated user receives file and profile photo with private Vary: Cookie caching
    const authApp = Fastify();
    await authApp.register(mediaRouter, {
      prefix: '/api/media',
      uploadsDir: tmpDir,
      resolveAuthUser: async () => SAMPLE_SESSION,
      resolveSigningSecret: async () => signingSecret,
    });

    const authFile = await authApp.inject({ method: 'GET', url: '/api/media/files/asset-a.txt' });
    assert.equal(authFile.statusCode, 200);
    assert.equal(authFile.body, 'hello-crm-media');
    assert.equal(authFile.headers['cache-control'], 'private, max-age=3600');
    assert.match(String(authFile.headers['vary']), /Cookie/i);

    const authProfile = await authApp.inject({ method: 'GET', url: '/api/media/profiles/avatar.jpg' });
    assert.equal(authProfile.statusCode, 200);
    assert.equal(authProfile.body, 'fake-jpeg-bytes');
    assert.equal(authProfile.headers['cache-control'], 'private, max-age=3600');
    assert.match(String(authProfile.headers['vary']), /Cookie/i);

    await authApp.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createSignedMediaFetchUrl leaves external third-party URLs untouched', async () => {
  const external = 'https://cdn.example.com/promo/banner.jpg';
  const result = await createSignedMediaFetchUrl(external, 300, 'any-secret');
  assert.equal(result, external);
});

test('buildContentDisposition names the download after the sender file, not the stored name', () => {
  assert.equal(
    buildContentDisposition('1795577115066_c93e04e5.rar', 'Frame Akreditasi Merr.rar'),
    `inline; filename="Frame Akreditasi Merr.rar"; filename*=UTF-8''Frame%20Akreditasi%20Merr.rar`
  );
  // a name without an extension keeps the stored one, and the stored name is the fallback when the sender name is empty
  assert.match(buildContentDisposition('1_ab.pdf', 'Proposal'), /filename="Proposal\.pdf"/);
  assert.match(buildContentDisposition('1_ab.pdf', ''), /filename="1_ab\.pdf"/);
  assert.match(buildContentDisposition('1_ab.pdf', null, 'attachment'), /^attachment; /);
  // non-ASCII names get an ASCII fallback plus the UTF-8 form; quotes and path parts cannot leak into the header
  const header = buildContentDisposition('1_ab.docx', 'Laporan "Q3" é/../x.docx');
  assert.ok(!header.includes('/'), header);
  assert.match(header, /filename\*=UTF-8''Laporan%20%22Q3%22%20%C3%A9_\.\._x\.docx/);
});

test('inferMimeFromFilename and archive saving support rar, 7z, tar, gz, and custom extensions', async () => {
  const { inferMimeFromFilename, resolveUploadsDir, saveMediaBufferFile } = await import('./media');
  assert.equal(inferMimeFromFilename('arsip.rar'), 'application/vnd.rar');
  assert.equal(inferMimeFromFilename('backup.7z'), 'application/x-7z-compressed');
  assert.equal(inferMimeFromFilename('dump.tar'), 'application/x-tar');
  assert.equal(inferMimeFromFilename('logs.gz'), 'application/gzip');
  assert.equal(inferMimeFromFilename('app.apk'), 'application/vnd.android.package-archive');

  const savedRar = await saveMediaBufferFile({
    buffer: Buffer.from('Rar!demo'),
    mimeType: 'application/octet-stream',
    fileName: 'Dokumen Klien.rar',
  });
  assert.ok(savedRar.filename.endsWith('.rar'), savedRar.filename);
  assert.equal(savedRar.mimeType, 'application/vnd.rar');

  const savedCdr = await saveMediaBufferFile({
    buffer: Buffer.from('CDRdemo'),
    mimeType: 'application/octet-stream',
    fileName: 'desain-banner.cdr',
  });
  assert.ok(savedCdr.filename.endsWith('.cdr'), savedCdr.filename);

  const savedRecAudio = await saveMediaBufferFile({
    buffer: Buffer.from('WEBM-AUDIO-DEMO'),
    mimeType: 'audio/webm',
    fileName: 'rekaman-telepon.weba',
  });
  assert.ok(savedRecAudio.filename.endsWith('.weba'), savedRecAudio.filename);
  assert.equal(savedRecAudio.mimeType, 'audio/webm');
  assert.equal(inferMimeFromFilename('rekaman-vc.webm'), 'video/webm');

  const uploadsDir = resolveUploadsDir();
  for (const name of [savedRar.filename, savedCdr.filename, savedRecAudio.filename]) {
    await fs.promises.unlink(path.join(uploadsDir, name)).catch(() => {});
    await fs.promises.unlink(path.join(uploadsDir, '.meta', `${name}.json`)).catch(() => {});
  }
});

test('mediaRouter supports paginated/filtered listing and criteria/selection bulk-delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-media-pagination-bulk-'));
  const metaDir = path.join(tmpDir, '.meta');
  fs.mkdirSync(metaDir, { recursive: true });

  const oldDate = new Date(Date.now() - 40 * 86_400_000);
  const recentDate = new Date(Date.now() - 1 * 86_400_000);

  const seed = [
    { name: 'img-old-wa.jpg', size: 2048, mtime: oldDate, meta: { channel: 'WHATSAPP', sessionName: 'sales', source: 'INBOUND', originalFileName: 'nota-lama.jpg' } },
    { name: 'vid-old-ig.mp4', size: 4096, mtime: oldDate, meta: { channel: 'INSTAGRAM', sessionName: 'ig_main', source: 'INBOUND', originalFileName: 'rekaman-ig.mp4' } },
    { name: 'img-new-wa.png', size: 1024, mtime: recentDate, meta: { channel: 'WHATSAPP', sessionName: 'sales', source: 'UPLOAD', originalFileName: 'promo-baru.png' } },
    { name: 'doc-new-fb.pdf', size: 3072, mtime: recentDate, meta: { channel: 'FACEBOOK', sessionName: 'fb_page', source: 'OUTBOUND', originalFileName: 'katalog.pdf' } },
  ];

  for (const entry of seed) {
    const filePath = path.join(tmpDir, entry.name);
    fs.writeFileSync(filePath, Buffer.alloc(entry.size, 65));
    fs.utimesSync(filePath, entry.mtime, entry.mtime);
    fs.writeFileSync(path.join(metaDir, `${entry.name}.json`), JSON.stringify(entry.meta));
  }

  try {
    // User without broadcasts.send gets 403 on bulk-delete
    const viewerApp = Fastify();
    viewerApp.addHook('onRequest', async (req) => {
      (req as any)._authResolved = true;
      (req as any)._authUser = SAMPLE_SESSION;
    });
    await viewerApp.register(mediaRouter, {
      prefix: '/api/media',
      uploadsDir: tmpDir,
      resolveAuthUser: async () => SAMPLE_SESSION,
    });
    const forbiddenRes = await viewerApp.inject({
      method: 'POST',
      url: '/api/media/bulk-delete',
      payload: { filenames: ['img-old-wa.jpg'] },
    });
    assert.equal(forbiddenRes.statusCode, 403);
    await viewerApp.close();

    // Admin/editor session tests pagination, filters, dry-run preview, criteria delete, and explicit delete
    const adminSession: AuthUserSession = {
      ...SAMPLE_SESSION,
      role: 'ADMIN',
      permissions: ['broadcasts', 'broadcasts.send', 'conversations'],
    };
    const adminApp = Fastify();
    adminApp.addHook('onRequest', async (req) => {
      (req as any)._authResolved = true;
      (req as any)._authUser = adminSession;
    });
    await adminApp.register(mediaRouter, {
      prefix: '/api/media',
      uploadsDir: tmpDir,
      resolveAuthUser: async () => adminSession,
    });

    // Page 1, limit 2
    const page1Res = await adminApp.inject({
      method: 'GET',
      url: '/api/media?page=1&limit=2',
    });
    assert.equal(page1Res.statusCode, 200);
    const page1Body = page1Res.json();
    assert.equal(page1Body.data.length, 2);
    assert.equal(page1Body.pagination.total, 4);
    assert.equal(page1Body.pagination.totalAll, 4);
    assert.equal(page1Body.pagination.totalPages, 2);
    assert.deepEqual(page1Body.facets.channels, ['FACEBOOK', 'INSTAGRAM', 'WHATSAPP']);

    // Filter by channel=WHATSAPP & olderThanDays=30
    const oldWaRes = await adminApp.inject({
      method: 'GET',
      url: '/api/media?page=1&limit=10&channel=WHATSAPP&olderThanDays=30',
    });
    assert.equal(oldWaRes.statusCode, 200);
    const oldWaBody = oldWaRes.json();
    assert.equal(oldWaBody.data.length, 1);
    assert.equal(oldWaBody.data[0].filename, 'img-old-wa.jpg');

    // Dry-run bulk delete for olderThanDays=30 should preview 2 old files without removing them
    const dryRunRes = await adminApp.inject({
      method: 'POST',
      url: '/api/media/bulk-delete',
      payload: { dryRun: true, criteria: { olderThanDays: 30 } },
    });
    assert.equal(dryRunRes.statusCode, 200);
    const dryRunBody = dryRunRes.json();
    assert.equal(dryRunBody.data.dryRun, true);
    assert.equal(dryRunBody.data.count, 2);
    assert.equal(dryRunBody.data.totalBytes, 2048 + 4096);
    assert.equal(fs.existsSync(path.join(tmpDir, 'img-old-wa.jpg')), true);

    // Execute bulk delete for olderThanDays=30
    const execCriteriaRes = await adminApp.inject({
      method: 'POST',
      url: '/api/media/bulk-delete',
      payload: { criteria: { olderThanDays: 30 } },
    });
    assert.equal(execCriteriaRes.statusCode, 200);
    const execCriteriaBody = execCriteriaRes.json();
    assert.equal(execCriteriaBody.data.deleted, 2);
    assert.equal(execCriteriaBody.data.freedBytes, 2048 + 4096);
    assert.equal(fs.existsSync(path.join(tmpDir, 'img-old-wa.jpg')), false);
    assert.equal(fs.existsSync(path.join(metaDir, 'img-old-wa.jpg.json')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'vid-old-ig.mp4')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'img-new-wa.png')), true);

    // Explicit filenames bulk delete for doc-new-fb.pdf
    const explicitRes = await adminApp.inject({
      method: 'POST',
      url: '/api/media/bulk-delete',
      payload: { filenames: ['doc-new-fb.pdf'] },
    });
    assert.equal(explicitRes.statusCode, 200);
    assert.equal(explicitRes.json().data.deleted, 1);
    assert.equal(fs.existsSync(path.join(tmpDir, 'doc-new-fb.pdf')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'img-new-wa.png')), true);

    await adminApp.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
