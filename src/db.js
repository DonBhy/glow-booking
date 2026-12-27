// Database access. Uses PostgreSQL when DATABASE_URL is set. Otherwise uses
// PGlite, which is real Postgres running inside Node and saved to a folder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let impl = null;

// Only one running server may use the embedded database folder at a time.
// Two at once would damage it, so a small lock file guards the folder.
let lockFile = null;
function takeLock(dir) {
  const file = `${dir}.lock`;
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); throw new Error(`The database in ${dir} is already in use by another Glow Booking server (process ${pid}). Stop it first.`); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.writeFileSync(file, String(process.pid));
  lockFile = file;
}

export async function initDb({ memory = false, url = config.databaseUrl } = {}) {
  if (impl) await closeDb();
  const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  if (url && !memory) {
    const { default: pg } = await import('pg');
    // With DATABASE_SSL=true, our own ssl setting is used. An "sslmode" in the
    // address would override it and can refuse a hosted database's certificate.
    const address = config.databaseSsl ? url.replace(/([?&])sslmode=[^&]*&?/i, '$1').replace(/[?&]$/, '') : url;
    const pool = new pg.Pool({
      connectionString: address,
      ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
    });
    await pool.query(schema);
    impl = {
      query: (text, params) => pool.query(text, params),
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn({ query: (t, p) => c.query(t, p) });
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          c.release();
        }
      },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const { btree_gist } = await import('@electric-sql/pglite/contrib/btree_gist');
    let dir;
    if (!memory) {
      dir = path.resolve(config.dataDir);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      takeLock(dir);
    }
    const lite = await PGlite.create({ dataDir: dir, extensions: { btree_gist } });
    await lite.exec(schema);
    impl = {
      query: (text, params) => lite.query(text, params),
      tx: (fn) => lite.transaction((t) => fn({ query: (text, params) => t.query(text, params) })),
      close: () => lite.close(),
    };
  }
}

export const db = {
  query: (text, params) => impl.query(text, params),
  tx: (fn) => impl.tx(fn),
};

export async function closeDb() {
  if (impl) await impl.close();
  impl = null;
  if (lockFile) { fs.rmSync(lockFile, { force: true }); lockFile = null; }
}

export const rows = async (q, text, params) => (await q.query(text, params)).rows;
export const one = async (q, text, params) => (await q.query(text, params)).rows[0] || null;
