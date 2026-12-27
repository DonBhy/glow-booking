// Glow Booking server: WhatsApp webhook, owner dashboard and the scheduler.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config.js';
import { closeDb, db, initDb, one } from './db.js';
import crypto from 'node:crypto';
import { adminRouter } from './admin.js';
import { platformRouter } from './platform.js';
import { receiveWebhook, verifyWebhook } from './whatsapp/webhook.js';
import { startScheduler } from './scheduler.js';
import { seedDemo } from './salons.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  // The raw body is kept so the WhatsApp signature can be checked.
  app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

  app.get('/healthz', async (req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true, whatsapp: config.waMode });
  });
  app.get('/webhook', verifyWebhook);
  app.post('/webhook', receiveWebhook);
  app.use('/api/platform', platformRouter());
  app.use('/api', adminRouter());
  app.use('/admin', express.static(path.join(publicDir, 'admin'), { extensions: ['html'] }));
  app.use('/platform', express.static(path.join(publicDir, 'platform'), { extensions: ['html'] }));
  app.get('/', (req, res) => res.redirect('/admin/'));
  return app;
}

async function main() {
  if (config.waMode === 'live' && (!config.waAppSecret || !config.waVerifyToken)) {
    console.error('WHATSAPP_MODE=live needs WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN. See README.md.');
    process.exit(1);
  }
  await initDb();
  if (!(await one(db, 'SELECT id FROM salons LIMIT 1'))) {
    const demo = await seedDemo({
      email: process.env.SEED_ADMIN_EMAIL || undefined, password: process.env.SEED_ADMIN_PASSWORD || undefined,
      ownerWhatsapp: process.env.DEMO_OWNER_WHATSAPP || '', bookingWhatsapp: process.env.DEMO_BOOKING_WHATSAPP || '',
    });
    const note = `Demo salon created: ${demo.salon.name}\nDashboard login: ${demo.email}\nPassword: ${demo.password}\n`;
    console.log(`\n${note}`);
    if (!config.databaseUrl) fs.writeFileSync(path.join(path.dirname(path.resolve(config.dataDir)), 'demo-login.txt'), note, { mode: 0o600 });
  }
  if (!config.platformPassword) {
    config.platformPassword = crypto.randomBytes(12).toString('base64url');
    console.log(`\nOnboarding page (/platform) password for this run: ${config.platformPassword}\nSet PLATFORM_ADMIN_PASSWORD to choose your own. Without it, the password changes at every start.\n`);
  }
  const app = createApp();
  const server = app.listen(config.port, (err) => {
    if (err) { console.error(`Could not start on port ${config.port}: ${err.message}`); closeDb().finally(() => process.exit(1)); return; }
    console.log(`Glow Booking is running on port ${config.port} (WhatsApp mode: ${config.waMode})`);
    console.log(`Database: ${config.databaseUrl ? 'PostgreSQL' : `practice database in ${path.resolve(config.dataDir)}`}`);
  });
  const stopScheduler = config.schedulerEnabled ? startScheduler() : () => {};
  // Close the database cleanly when the server is stopped.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopScheduler();
    server.close();
    closeDb().catch(() => {}).finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
