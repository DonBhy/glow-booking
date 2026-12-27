// All settings come from environment variables. See .env.example.
const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  // PostgreSQL connection string. When empty, an embedded Postgres (PGlite)
  // is used and saved on disk in DATA_DIR. Good for trying things out.
  databaseUrl: env.DATABASE_URL || '',
  databaseSsl: env.DATABASE_SSL === 'true',
  dataDir: env.DATA_DIR || './data/pg',
  // 'mock' = nothing is sent to WhatsApp (messages show in the simulator).
  // 'live' = messages go through the WhatsApp Cloud API.
  waMode: env.WHATSAPP_MODE === 'live' ? 'live' : 'mock',
  graphVersion: env.GRAPH_API_VERSION || 'v24.0',
  waToken: env.WHATSAPP_TOKEN || '',
  waAppSecret: env.WHATSAPP_APP_SECRET || '',
  waVerifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
  templateLang: env.WHATSAPP_TEMPLATE_LANG || 'en',
  // RENDER_EXTERNAL_URL is filled in by Render.com by itself, so PUBLIC_URL can stay empty there.
  publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
  secureCookies: env.SECURE_COOKIES === 'true',
  // Password for the onboarding page at /platform, where new salons are added.
  platformPassword: env.PLATFORM_ADMIN_PASSWORD || '',
  schedulerEnabled: env.SCHEDULER !== 'off',
};
