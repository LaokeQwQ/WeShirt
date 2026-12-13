import pg from 'pg'
import { createCloudBasePostgresSiteStore } from '../../packages/core/site-store.js'
import { createCloudBasePostgresAtomicStore } from '../../packages/core/mobile-store-postgres.js'

const rpc = {
  weshirt_site_store_get: { p_key: 'text' },
  weshirt_site_store_get_many: { p_keys: 'text[]' },
  weshirt_site_store_put: { p_key: 'text', p_value: 'jsonb' },
  weshirt_site_store_delete: { p_key: 'text' },
  weshirt_site_store_list_keys: { p_prefix: 'text', p_after: 'text', p_limit: 'integer' },
  weshirt_site_store_read_chunk: { p_key: 'text', p_offset: 'integer', p_digest: 'text' },
  weshirt_site_store_stage: { p_id: 'text', p_part: 'integer', p_text: 'text', p_import: 'boolean' },
  weshirt_site_store_commit: { p_id: 'text', p_parts: 'integer', p_key: 'text', p_import: 'boolean' },
  weshirt_mobile_atomic_get: { p_key_digest: 'text' },
  weshirt_mobile_atomic_cas: {
    p_key_digest: 'text', p_expected_version: 'text', p_next_version: 'uuid', p_value: 'jsonb', p_expires_at_ms: 'bigint',
  },
}

// Every function and cast comes from this allowlist. All application data is
// bound as parameters; JSON strings, arrays and null need explicit encoding.
const calls = Object.fromEntries(Object.entries(rpc).map(([name, args]) => {
  const parameters = Object.entries(args)
  const positions = parameters.map(([, type], index) => `$${index + 1}::${type}`)
  return [name, { parameters, query: `SELECT public.${name}(${positions.join(', ')}) AS data` }]
}))

export function createVpsDatabaseStores(database) {
  const rdb = {
    async rpc(name, args) {
      if (!Object.hasOwn(calls, name)) throw new Error('postgres_rpc_not_allowed')
      const { query, parameters } = calls[name]
      const values = parameters.map(([key, type]) => type === 'jsonb' ? JSON.stringify(args[key]) : args[key])
      const { rows } = await database.query(query, values)
      return { data: rows[0]?.data }
    },
  }
  return { kind: 'postgres', store: createCloudBasePostgresSiteStore(rdb), atomicStore: createCloudBasePostgresAtomicStore(rdb) }
}

export function createVpsDatabase(connectionString, { onError } = {}) {
  // The production identity never uses the PostgreSQL owner/admin password.
  // Reject raw or percent-encoded NUL bytes and line breaks before pg-protocol serialization.
  let url
  if (typeof connectionString === 'string' && !/[\0\r\n]|%00/.test(connectionString)) {
    try { url = new URL(connectionString) } catch { /* Report the name of the invalid setting only. */ }
  }
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'weshirt_app' || !url.password || !url.hostname || url.pathname.length < 2 || url.hash) {
    throw new Error('database_url_invalid')
  }
  const pool = new pg.Pool({
    connectionString, max: 12, connectionTimeoutMillis: 4000, idleTimeoutMillis: 30_000,
    query_timeout: 8000, statement_timeout: 6000, idle_in_transaction_session_timeout: 10000,
    keepAlive: true, keepAliveInitialDelayMillis: 10_000, application_name: 'weshirt-vps',
  })
  pool.on('error', () => onError?.('database_connection_lost'))
  return pool
}

export async function verifyVpsDatabase(database, { store, atomicStore }) {
  const { rows } = await database.query(`
    SELECT current_user = 'weshirt_app' AND session_user = 'weshirt_app'
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND pg_catalog.pg_has_role(current_user, 'service_role', 'USAGE') AS allowed
    FROM pg_catalog.pg_roles WHERE rolname = current_user
  `)
  if (rows[0]?.allowed !== true) throw new Error('database_role_invalid')
  const signatures = Object.entries(rpc).map(([name, args]) => `public.${name}(${Object.values(args).join(',')})`)
  const { rows: functions } = await database.query(`
    SELECT count(*)::integer AS available
    FROM unnest($1::text[]) AS signatures(signature)
    WHERE pg_catalog.has_function_privilege(pg_catalog.to_regprocedure(signature), 'EXECUTE')
  `, [signatures])
  if (functions[0]?.available !== signatures.length) throw new Error('database_migrations_missing')
  await Promise.all([store.get('meta:site'), atomicStore.get('mobile:limit:diagnostic:vps')])
}
