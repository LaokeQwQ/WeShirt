import assert from 'node:assert/strict'
import test from 'node:test'
import { communitySnapshot } from '../server/community-snapshot.js'

test('request reads coalesce without depending on the platform queueMicrotask global', async t => {
  t.mock.method(globalThis, 'queueMicrotask', () => { throw new Error('Desktop-only scheduler') })
  const calls = []
  const store = { async getMany(entries) { calls.push(entries); return entries.map(([key]) => key) } }
  const { store: request } = communitySnapshot({}, store)
  assert.deepEqual(await Promise.all([request.get('a'), request.get('b'), request.get('a')]), ['a', 'b', 'a'])
  assert.deepEqual(calls, [[['a', null], ['b', null]]])
})
