import { createRemoteMobileAtomicStore } from '../../packages/core/mobile-store.js'
import { createCloudBasePostgresAtomicStore } from '../../packages/core/mobile-store-postgres.js'
import { createCloudBasePostgresSiteStore, createRemoteSiteStore, siteStoreUnavailable } from '../../packages/core/site-store.js'
import { readOnlyDatabase } from '../cloudbase-fn/weshirt-api-preview/handler.mjs'

const cloudbaseGateway = /^(?:[a-z0-9-]+\.[a-z0-9-]+\.app\.tcloudbase\.com|[a-z0-9-]+\.service\.tcloudbase\.com|[a-z0-9-]+\.api\.tcloudbasegateway\.com)$/
const bridgePath = /^(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/

export function cloudBaseStorageMode(env) {
  const mode = env.WESHIRT_STORAGE_MODE ?? 'cloudbase-direct'
  if (!['cloudbase-direct', 'cloudbase-bridge'].includes(mode)) throw new Error('WESHIRT_STORAGE_MODE is invalid')
  return mode
}

function configuredEndpoint(env, key) {
  const value = env[key]
  let url
  try { url = new URL(value) } catch { /* Use the same validation error without including request data. */ }
  if (!url || url.protocol !== 'https:' || url.href !== value || url.port || url.username || url.password ||
    url.search || url.hash || !cloudbaseGateway.test(url.hostname) || !bridgePath.test(url.pathname)) {
    throw new Error(key + ' must be an exact CloudBase HTTPS gateway endpoint')
  }
  return url.href
}

function configuredSecret(env, key) {
  const value = env[key]
  if (typeof value !== 'string' || !/^[\x21-\x7e]{32,512}$/.test(value)) throw new Error(key + ' is invalid')
  return value
}

function readOnlyStores(store, atomicStore) {
  const denySiteWrite = async () => { throw siteStoreUnavailable() }
  const denyAtomicWrite = async () => { throw new Error('mobile_store_unavailable') }
  return {
    store: { get: store.get, getMany: store.getMany, list: store.list, put: denySiteWrite, del: denySiteWrite },
    atomicStore: { consistency: atomicStore.consistency, durable: atomicStore.durable, get: atomicStore.get, compareAndSet: denyAtomicWrite },
  }
}

export function cloudBaseStorage({ env, rdb, staging, fetch: fetcher = globalThis.fetch }) {
  const mode = cloudBaseStorageMode(env)
  if (mode === 'cloudbase-direct') {
    if (typeof rdb?.rpc !== 'function') throw new Error('CloudBase PostgreSQL RPC is required')
    const database = staging ? readOnlyDatabase(rdb) : rdb
    return { store: createCloudBasePostgresSiteStore(database), atomicStore: createCloudBasePostgresAtomicStore(database) }
  }

  const site = configuredEndpoint(env, 'SITE_STORE_URL')
  const mobile = configuredEndpoint(env, 'MOBILE_ATOMIC_STORE_URL')
  const siteSecret = configuredSecret(env, 'SITE_STORE_SECRET')
  const mobileSecret = configuredSecret(env, 'MOBILE_ATOMIC_STORE_SECRET')
  if (site === mobile || siteSecret === mobileSecret) throw new Error('CloudBase storage bridges require separate endpoints and credentials')
  const store = createRemoteSiteStore({ url: site, secret: siteSecret, fetch: fetcher })
  const atomicStore = createRemoteMobileAtomicStore({ MOBILE_ATOMIC_STORE_URL: mobile, MOBILE_ATOMIC_STORE_SECRET: mobileSecret }, fetcher)
  return staging ? readOnlyStores(store, atomicStore) : { store, atomicStore }
}
