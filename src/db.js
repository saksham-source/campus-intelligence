import pg from 'pg';

export function connect(connectionString, { production, DATABASE_CA, max = 10 } = {}) {
  const url = new URL(connectionString);
  if (production) {
    // pg connection-string SSL options override the TLS object below.
    for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert']) url.searchParams.delete(key);
  }
  const pool = new pg.Pool({
    connectionString: url.toString(), max, connectionTimeoutMillis: 4000,
    types: { getTypeParser: (oid, format) => oid === 1082 && format !== 'binary'
      ? value => value : pg.types.getTypeParser(oid, format) },
    options: '-c timezone=UTC -c statement_timeout=12000 -c idle_in_transaction_session_timeout=20000',
    ...(production && { ssl: { rejectUnauthorized: true, ...(DATABASE_CA && { ca: DATABASE_CA }) } })
  });
  pool.on('error', () => console.error(JSON.stringify({ level: 'error', event: 'database.idle_error' })));
  return pool;
}

export async function transaction(pool, organizationId, run) {
  const db = await pool.connect();
  let releaseError;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('search_path', 'pg_catalog, campus', true), set_config('campus.organization_id', $1, true)", [organizationId ?? '']);
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    db.release(releaseError);
  }
}

export async function one(db, query, values = []) {
  return (await db.query(query, values)).rows[0];
}

export async function verifyRuntimeRole(pool) {
  const role = await one(pool, `
    SELECT pg_has_role(current_user, 'campus_runtime', 'USAGE') AS runtime,
           EXISTS (SELECT FROM pg_roles r WHERE (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole)
             AND pg_has_role(current_user, r.oid, 'MEMBER')) AS elevated,
           EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
             WHERE n.nspname='campus' AND c.relkind='r'
              AND (pg_has_role(current_user, c.relowner, 'MEMBER')
                OR (c.relname NOT IN ('tenant_directory','worker_health','public_rate_limits')
                  AND (NOT row_security_active(c.oid) OR NOT c.relforcerowsecurity)))) AS unsafe_tables,
           has_table_privilege(current_user, 'campus.audit_events', 'UPDATE,DELETE,TRUNCATE,TRIGGER') AS mutable_audit
  `);
  if (!role.runtime || role.elevated || role.unsafe_tables || role.mutable_audit) {
    throw new Error('DATABASE_URL must use a restricted campus runtime role with forced RLS and append-only audit');
  }
}
