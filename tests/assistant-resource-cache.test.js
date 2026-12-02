import test from 'node:test'
import assert from 'node:assert/strict'
import { createAssistantResourceCache } from '../frontend/src/assistantResourceCache.js'

function fixture(){
  const calls=[];let time=1000
  const cache=createAssistantResourceCache({now:()=>time,request:key=>new Promise((resolve,reject)=>calls.push({key,resolve,reject}))})
  cache.setSession('A','token-A')
  return {cache,calls,advance:ms=>{time+=ms}}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve))

test('preload and page share the status GET and leave history opt-in',async()=>{
  const {cache,calls}=fixture();cache.prefetch();const status=cache.read('status');await tick()
  assert.deepEqual(calls.map(row=>row.key),['status'])
  calls[0].resolve({ready:true});await status
  assert.equal(cache.state.status.data.ready,true)
  assert.equal(cache.state.history.loading,false)
})
test('fresh cache avoids duplicate visits; expired history refreshes and keeps the last snapshot',async()=>{
  const {cache,calls,advance}=fixture();const first=cache.read('history');await tick();calls[0].resolve({messages:[{content:'A only'}]});await first
  const local=await cache.read('history');local.messages[0].content='unsaved edit'
  assert.equal(cache.state.history.data.messages[0].content,'A only')
  assert.equal(calls.length,1)
  advance(15001);const next=cache.read('history');await tick()
  assert.equal(calls.length,2);assert.equal(cache.state.history.data.messages[0].content,'A only');assert.equal(cache.state.history.loading,true)
  calls[1].resolve({messages:[{content:'fresh'}]});await next;assert.equal(cache.state.history.data.messages[0].content,'fresh')
})
test('logout and account/session changes synchronously erase private history; late old responses cannot reappear',async()=>{
  const {cache,calls}=fixture();const a=cache.read('history');await tick()
  cache.publish('status',{ready:true});cache.setSession('B','token-B')
  assert.equal(cache.state.status.data,null);assert.equal(cache.state.history.loading,false)
  const b=cache.read('history');await tick();calls[0].resolve({messages:[{content:'private A'}]});await a
  assert.equal(cache.state.history.data,null);assert.equal(cache.state.history.loading,true)
  calls[1].resolve({messages:[{content:'private B'}]});await b
  cache.setSession('B','rotated-token');assert.equal(cache.state.history.data,null)
  cache.setSession();assert.equal(await cache.read('history'),null);assert.equal(calls.length,2)
})
test('a late read cannot restore history deleted by a successful mutation',async()=>{
  const {cache,calls}=fixture();const first=cache.read('history');await tick()
  cache.publish('history',{messages:[]});calls[0].resolve({messages:[{content:'deleted'}]});await first
  assert.deepEqual(cache.state.history.data,{messages:[]})
})
test('history retry clears its error and leaves status intact',async()=>{
  const {cache,calls}=fixture();cache.publish('status',{ready:true});const failed=cache.read('history');await tick();calls[0].reject(new Error('history unavailable'));await failed
  assert.equal(cache.state.history.error,'history unavailable')
  const retry=cache.read('history',{force:true});await tick()
  assert.equal(calls.length,2);assert.equal(cache.state.history.error,'');assert.equal(cache.state.status.data.ready,true)
  calls[1].resolve({messages:[]});await retry;assert.deepEqual(cache.state.history.data,{messages:[]})
})
test('queued prefetch never starts requests after logout in the same turn',async()=>{
  const {cache,calls}=fixture();cache.prefetch();cache.setSession();await tick();assert.equal(calls.length,0)
})
