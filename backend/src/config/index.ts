import dotenv from 'dotenv';
dotenv.config();

function parseAllowedHostRules(raw?: string | null): string[] {
  return String(raw || '')
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .split('/')[0]
        .replace(/:\d+$/, '')
    )
    .filter((entry) => Boolean(entry) && entry !== '*');
}

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

export const config = {
  port: parseInt(process.env.PORT || '5000', 10),
  databaseUrl: process.env.DATABASE_URL || 'postgresql://crm_user:crm_password@localhost:5432/crm_db?schema=public',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  waha: {
    baseUrl: process.env.WAHA_BASE_URL || 'http://localhost:3000',
    apiKey: process.env.WAHA_API_KEY || '',
    session: process.env.WAHA_SESSION || 'default',
  },
  webhookUrl: process.env.WEBHOOK_URL || 'http://localhost:5000/api/waha/webhook',
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3001',
  reneo: {
    panelUrl: process.env.RENEO_PANEL_URL || 'http://host.docker.internal:8000',
    oauthUrl: process.env.RENEO_OAUTH_URL || '',
    appToken: process.env.RENEO_APP_TOKEN || '',
    // Production containers always enforce Reneo runtime + hostname/domain allowlist.
    requireReneoEnv: IS_PRODUCTION || process.env.CRM_REQUIRE_RENEO_ENV === 'true',
    enforceDomain: IS_PRODUCTION || process.env.CRM_ENFORCE_DOMAIN === 'true',
    allowedDomains: parseAllowedHostRules(process.env.CRM_ALLOWED_DOMAINS),
  },
  meta: {
    appId: process.env.META_APP_ID || '',
    appSecret: process.env.META_APP_SECRET || '',
    instagramAppId: process.env.INSTAGRAM_APP_ID || '',
    instagramAppSecret: process.env.INSTAGRAM_APP_SECRET || '',
    instagramConfigId: process.env.INSTAGRAM_CONFIG_ID || '',
    facebookConfigId: process.env.FACEBOOK_CONFIG_ID || '',
    whatsappConfigId: process.env.WHATSAPP_CONFIG_ID || '',
    threadsAppId: process.env.THREADS_APP_ID || '',
    threadsAppSecret: process.env.THREADS_APP_SECRET || '',
    webhookVerifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || '',
    publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
  },
  calls: {
    iceServersJson: process.env.CALL_ICE_SERVERS_JSON || '',
    turnUrl: process.env.CALL_TURN_URL || process.env.TURN_URL || '',
    turnUsername: process.env.CALL_TURN_USERNAME || process.env.TURN_USERNAME || '',
    turnCredential: process.env.CALL_TURN_CREDENTIAL || process.env.TURN_CREDENTIAL || '',
    turnStaticSecret:
      process.env.CALL_TURN_STATIC_AUTH_SECRET || process.env.TURN_STATIC_AUTH_SECRET || '',
    cloudflareTurnTokenId: process.env.CLOUDFLARE_TURN_TOKEN_ID || '',
    cloudflareTurnApiToken: process.env.CLOUDFLARE_TURN_API_TOKEN || '',
  },
};

