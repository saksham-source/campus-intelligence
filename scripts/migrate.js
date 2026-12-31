import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { connect, one, transaction } from '../src/db.js';

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error('Set MIGRATION_DATABASE_URL to the schema owner connection');
const pool = connect(url, { production: process.env.NODE_ENV === 'production', DATABASE_CA: process.env.DATABASE_CA, max: 1 });
try {
  await transaction(pool, null, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('campus:intelligence:migrations'))");
    await db.query(`CREATE TABLE IF NOT EXISTS public.campus_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz DEFAULT now())`);
    const directory = new URL('../db/', import.meta.url);
    for (const name of (await readdir(directory)).filter(name => /^\d+_.+\.sql$/.test(name)).sort()) {
      const sql = await readFile(new URL(name, directory), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const applied = await one(db, 'SELECT checksum FROM public.campus_migrations WHERE name=$1', [name]);
      if (applied) {
        if (applied.checksum !== checksum) throw new Error('Applied migration changed: ' + name);
        continue;
      }
      await db.query(sql);
      await db.query('INSERT INTO public.campus_migrations (name,checksum) VALUES ($1,$2)', [name, checksum]);
      console.log('Applied ' + name);
    }
  });
} finally {
  await pool.end();
}
