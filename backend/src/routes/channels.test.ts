import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { AuthUserSession } from './auth';
import channelsRouter from './channels';
import { licenseService } from '../services/license.service';
import { formatMetaGraphError } from '../services/channel.service';
import {
  isMetaRateLimited,
  parseMetaMaxUsagePercent,
  resetMetaRateLimitForTests,
  shouldPollChannelInBackground,
} from '../services/omnichannelSync.service';
import { createSignedMediaFetchUrl } from './media';

const ADMIN_SESSION: AuthUserSession = {
  id: 'admin-1',
  name: 'Admin Uji',
  email: 'admin@example.com',
  role: 'ADMIN',
  permissions: ['settings.edit', 'conversations'],
  companyId: 'default',
};

function attachTestAdminAuth(app: ReturnType<typeof Fastify>) {
  app.addHook('onRequest', async (req: any) => {
    req._authResolved = true;
    req._authUser = ADMIN_SESSION;
  });
}

test('channelsRouter /oauth/start redirects Instagram to direct Instagram Business Login when credentials are set', async () => {
  const prevIgId = process.env.INSTAGRAM_APP_ID;
  const prevIgSecret = process.env.INSTAGRAM_APP_SECRET;
  const prevMetaSecret = process.env.META_APP_SECRET;
  const origAssertQuota = licenseService.assertQuota.bind(licenseService);

  process.env.INSTAGRAM_APP_ID = '871389739311044';
  process.env.INSTAGRAM_APP_SECRET = 'ig-test-secret-value';
  process.env.META_APP_SECRET = '';
  (licenseService as any).assertQuota = async () => undefined;

  const app = Fastify();
  attachTestAdminAuth(app);
  await app.register(channelsRouter, { prefix: '/api/channels' });

  try {
    const cfgRes = await app.inject({ method: 'GET', url: '/api/channels/oauth/config' });
    assert.equal(cfgRes.statusCode, 200);
    const cfgBody = cfgRes.json();
    assert.equal(cfgBody.success, true);
    assert.equal(cfgBody.data.directInstagramReady, true);
    assert.equal(cfgBody.data.instagramAppId, '871389739311044');
    assert.equal(cfgBody.data.hasInstagramAppSecret, true);

    const startRes = await app.inject({
      method: 'GET',
      url: '/api/channels/oauth/start?channel=INSTAGRAM',
      headers: { host: 'crm.reneo.my.id', 'x-forwarded-proto': 'https' },
    });
    assert.equal(startRes.statusCode, 302);
    const location = String(startRes.headers.location || '');
    const parsed = new URL(location);
    assert.equal(parsed.origin, 'https://www.instagram.com');
    assert.equal(parsed.pathname, '/oauth/authorize');
    assert.equal(parsed.searchParams.get('client_id'), '871389739311044');
    assert.equal(parsed.searchParams.get('enable_fb_login'), '0');
    assert.equal(parsed.searchParams.get('force_reauth'), '0');
    assert.equal(parsed.searchParams.get('response_type'), 'code');
    assert.equal(
      parsed.searchParams.get('redirect_uri'),
      'https://crm.reneo.my.id/api/channels/oauth/callback'
    );
    const scopes = String(parsed.searchParams.get('scope') || '').split(',');
    assert.deepEqual(scopes, [
      'instagram_business_basic',
      'instagram_business_manage_comments',
      'instagram_business_manage_messages',
      'instagram_business_content_publish',
      'instagram_business_manage_insights',
    ]);
    assert.ok(parsed.searchParams.get('state'));
  } finally {
    (licenseService as any).assertQuota = origAssertQuota;
    await app.close();
    if (prevIgId === undefined) delete process.env.INSTAGRAM_APP_ID;
    else process.env.INSTAGRAM_APP_ID = prevIgId;
    if (prevIgSecret === undefined) delete process.env.INSTAGRAM_APP_SECRET;
    else process.env.INSTAGRAM_APP_SECRET = prevIgSecret;
    if (prevMetaSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevMetaSecret;
  }
});

test('channelsRouter /oauth/start uses Meta Instagram Unified Login config 1125506166779553 with prompt=login by default', async () => {
  const prevIgId = process.env.INSTAGRAM_APP_ID;
  const prevIgSecret = process.env.INSTAGRAM_APP_SECRET;
  const prevMetaSecret = process.env.META_APP_SECRET;
  const prevIgConfig = process.env.INSTAGRAM_CONFIG_ID;
  const origAssertQuota = licenseService.assertQuota.bind(licenseService);

  delete process.env.INSTAGRAM_APP_ID;
  delete process.env.INSTAGRAM_APP_SECRET;
  delete process.env.INSTAGRAM_CONFIG_ID;
  process.env.META_APP_SECRET = 'meta-test-secret-value';
  (licenseService as any).assertQuota = async () => undefined;

  const app = Fastify();
  attachTestAdminAuth(app);
  await app.register(channelsRouter, { prefix: '/api/channels' });

  try {
    const cfgRes = await app.inject({ method: 'GET', url: '/api/channels/oauth/config' });
    assert.equal(cfgRes.statusCode, 200);
    const cfgBody = cfgRes.json();
    assert.equal(cfgBody.data.unifiedInstagramReady, true);
    assert.equal(cfgBody.data.instagramConfigId, '1125506166779553');

    const startRes = await app.inject({
      method: 'GET',
      url: '/api/channels/oauth/start?channel=INSTAGRAM',
      headers: { host: 'crm.reneo.my.id', 'x-forwarded-proto': 'https' },
    });
    assert.equal(startRes.statusCode, 302);
    const location = String(startRes.headers.location || '');
    const parsed = new URL(location);
    assert.equal(parsed.origin, 'https://www.facebook.com');
    assert.equal(parsed.pathname, '/dialog/oauth');
    assert.equal(parsed.searchParams.get('client_id'), '2556815898055273');
    assert.equal(parsed.searchParams.get('config_id'), '1125506166779553');
    assert.equal(parsed.searchParams.get('override_default_response_type'), 'true');
    assert.equal(parsed.searchParams.get('response_type'), 'code');
    assert.equal(parsed.searchParams.get('prompt'), 'login');
    assert.equal(
      parsed.searchParams.get('redirect_uri'),
      'https://crm.reneo.my.id/api/channels/oauth/callback'
    );
  } finally {
    (licenseService as any).assertQuota = origAssertQuota;
    await app.close();
    if (prevIgId === undefined) delete process.env.INSTAGRAM_APP_ID;
    else process.env.INSTAGRAM_APP_ID = prevIgId;
    if (prevIgSecret === undefined) delete process.env.INSTAGRAM_APP_SECRET;
    else process.env.INSTAGRAM_APP_SECRET = prevIgSecret;
    if (prevMetaSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevMetaSecret;
    if (prevIgConfig === undefined) delete process.env.INSTAGRAM_CONFIG_ID;
    else process.env.INSTAGRAM_CONFIG_ID = prevIgConfig;
  }
});

test('createSignedMediaFetchUrl resolves relative /api/media/files path to full public HTTPS URL for Meta Graph API', async () => {
  const signed = await createSignedMediaFetchUrl(
    '/api/media/files/promo-ig.jpg',
    900,
    'unit-test-secret-0123456789',
    'https://crm.reneo.my.id/'
  );
  const parsed = new URL(signed);
  assert.equal(parsed.origin, 'https://crm.reneo.my.id');
  assert.equal(parsed.pathname, '/api/media/files/promo-ig.jpg');
  assert.ok(parsed.searchParams.get('m_tok'));
});

test('formatMetaGraphError translates Instagram 24h window, token expiry, and recipient errors cleanly', () => {
  const windowErr = formatMetaGraphError(
    { response: { data: { error: { code: 10, error_subcode: 2534022, message: 'Message sent outside of allowed window' } } } },
    'INSTAGRAM'
  );
  assert.match(windowErr, /24 jam/i);

  const tokenErr = formatMetaGraphError(
    { response: { data: { error: { code: 190, message: 'Error validating access token' } } } },
    'INSTAGRAM'
  );
  assert.match(tokenErr, /kedaluwarsa|dicabut/i);

  const userErr = formatMetaGraphError(
    { response: { data: { error: { code: 100, error_user_msg: 'Aspect ratio is not supported' } } } },
    'INSTAGRAM'
  );
  assert.equal(userErr, 'Aspect ratio is not supported (Meta #100)');

  resetMetaRateLimitForTests();
  assert.equal(isMetaRateLimited(), false);
  const limitErr = formatMetaGraphError(
    { response: { data: { error: { code: 4, message: '(#4) Application request limit reached' } } } },
    'INSTAGRAM'
  );
  assert.match(limitErr, /Meta #4/i);
  assert.equal(isMetaRateLimited(), true);
  resetMetaRateLimitForTests();

  assert.equal(
    parseMetaMaxUsagePercent({ 'x-app-usage': JSON.stringify({ call_count: 82, total_cputime: 10, total_time: 12 }) }),
    82
  );
  assert.equal(
    parseMetaMaxUsagePercent({
      'x-business-use-case-usage': JSON.stringify({
        '17841403538998035': [{ type: 'instagram', call_count: 91, total_cputime: 5, total_time: 7 }],
      }),
    }),
    91
  );

  // Meta channels rely on Webhooks by default (0 background polling calls/hr)
  assert.equal(shouldPollChannelInBackground('INSTAGRAM', {}), false);
  assert.equal(shouldPollChannelInBackground('FACEBOOK', {}), false);
  assert.equal(shouldPollChannelInBackground('THREADS', {}), true);
  assert.equal(shouldPollChannelInBackground('INSTAGRAM', { OMNICHANNEL_BG_SYNC_META: 'true' }), true);
});

