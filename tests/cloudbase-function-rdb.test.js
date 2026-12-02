import test from 'node:test'
import assert from 'node:assert/strict'
import { createFunctionRdb } from '../tools/cloudbase-fn/rdb-client.mjs'

function fixture({ credential, rpc = async () => ({ data: true }) }) {
  let authCalls = 0
  let issuedAt = 100_000
  let exchanges = 0
  const operations = []
  const app = {
    auth() {
      authCalls++
      return {
        getClientCredential() {
          return credential(++exchanges)
        },
      }
    },
    rdb() {
      return {
        async rpc(name, args) {
          const { access_token } = await app.auth().getClientCredential()
          operations.push({ name, args, access_token })
          return rpc(name, args)
        },
      }
    },
  }
  return {
    database: createFunctionRdb(app, { now: () => issuedAt }),
    operations,
    exchanges: () => exchanges,
    authCalls: () => authCalls,
    advance: ms => { issuedAt += ms },
  }
}

test('reuses one exchange for concurrent and sequential operations with original parameters', async () => {
  const f = fixture({ credential: n => ({ access_token: 'fixture-' + n, expires_in: 3600 }) })
  const p = { p_key_digest: 'digest' }
  await Promise.all(Array.from({ length: 12 }, () => f.database.rpc('weshirt_mobile_atomic_get', p)))
  await f.database.rpc('weshirt_mobile_atomic_cas', p)
  assert.equal(f.authCalls(), 1)
  assert.equal(f.exchanges(), 1)
  assert.equal(f.operations.length, 13)
  assert.deepEqual(f.operations[12], { name: 'weshirt_mobile_atomic_cas', args: p, access_token: 'fixture-1' })
  f.advance(600_000)
  await f.database.rpc('weshirt_mobile_atomic_get', p)
  assert.equal(f.exchanges(), 2)
  assert.equal(f.operations.at(-1).access_token, 'fixture-2')
})

test('refreshes before the provider expiry, without extending the reuse period on reads', async () => {
  const f = fixture({ credential: n => ({ access_token: 'fixture-' + n, expires_in: 10 }) })
  await f.database.rpc('get')
  f.advance(8_999)
  await f.database.rpc('get')
  assert.equal(f.exchanges(), 1)
  f.advance(1)
  await f.database.rpc('get')
  assert.equal(f.exchanges(), 2)
})

test('a failed exchange is shared, produces no database operation and can be retried later', async () => {
  const f = fixture({
    credential: n => n === 1 ? Promise.reject(new Error('fixture_exchange')) : { access_token: 'fixture', expires_in: 3600 },
  })
  const results = await Promise.allSettled([f.database.rpc('get'), f.database.rpc('write')])
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected'])
  assert.equal(f.exchanges(), 1)
  assert.equal(f.operations.length, 0)
  await f.database.rpc('write')
  assert.equal(f.exchanges(), 2)
  assert.equal(f.operations.length, 1)
})

test('an exchange without expiry metadata can serve its operation without being reused', async () => {
  const f = fixture({ credential: () => ({ access_token: 'fixture' }) })
  await f.database.rpc('get')
  await f.database.rpc('get')
  assert.equal(f.exchanges(), 2)
})

test('does not send a credential whose reported lifetime elapsed during exchange', async () => {
  const f = fixture({
    credential: () => {
      f.advance(1000)
      return { access_token: 'fixture', expires_in: 1 }
    },
  })
  await assert.rejects(f.database.rpc('get'), /cloudbase_database_credential_unavailable/)
  assert.equal(f.operations.length, 0)
})

test('invalid credentials fail closed and a failed write only reaches the SDK once', async () => {
  const f = fixture({
    credential: n => n === 1 ? { access_token: 'invalid token', expires_in: 3600 } : { access_token: 'fixture', expires_in: 3600 },
    rpc: () => { throw new Error('fixture_timeout_after_possible_commit') },
  })
  await assert.rejects(f.database.rpc('cas'), /cloudbase_database_credential_unavailable/)
  assert.equal(f.operations.length, 0)
  await assert.rejects(f.database.rpc('cas'), /fixture_timeout_after_possible_commit/)
  assert.equal(f.operations.length, 1)
  assert.equal(f.exchanges(), 2)
})
