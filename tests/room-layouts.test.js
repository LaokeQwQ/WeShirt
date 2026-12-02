import test from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import { LIUYUAN_ROOM, roomLayout, unboundRoomSlot } from '../frontend/src/room/layouts.js'
import { propAngle } from '../frontend/src/room/motion.js'

test('柳园 has five washers and D1 on the left, plus a separate D2 facing the entrance', () => {
  const layout = roomLayout('liuyuan')
  const [dryer, ...washers] = layout.slots.slice(0, -1)
  const rearDryer = layout.slots.at(-1)
  assert.deepEqual(layout.order, ['D1', 1, 2, 3, 4, 5, 'D2'])
  assert.equal(dryer.kind, 'dryer')
  assert.ok(washers.every(slot => slot.kind === 'washer' && slot.x === dryer.x && slot.x < 0))
  assert.ok(layout.slots.slice(0, -1).every((slot, index, left) => index === 0 || left[index - 1].z > slot.z))
  assert.equal(rearDryer.no, 'D2')
  assert.ok(rearDryer.x > 0 && rearDryer.z < washers.at(-1).z && rearDryer.z > LIUYUAN_ROOM.back)
  const front = new THREE.Vector3(rearDryer.facing, 0, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), rearDryer.rotation)
  assert.ok(front.z > 0.95)
})

test('preview slots contain no machine IDs or availability data', () => {
  const layout = roomLayout('liuyuan')
  assert.equal(layout.preview, true)
  for (const slot of layout.slots) {
    const data = unboundRoomSlot(slot)
    assert.equal(data.layoutOnly, true)
    assert.equal(data.machineId, '')
    assert.equal(data.state, 'unknown')
    assert.equal(data.kind, slot.kind)
    assert.equal(data.availabilityLabel, '机位尚未绑定')
  }
  assert.equal(roomLayout('meiyuan'), null)
  assert.equal(roomLayout('toString'), null)
})

test('the preview frames all seven door centers on a narrow phone', () => {
  const { cameras, slots } = roomLayout('liuyuan')
  const camera = new THREE.PerspectiveCamera(cameras.portrait.fov, 0.5, 0.1, 60)
  camera.position.fromArray(cameras.portrait.pos)
  camera.lookAt(new THREE.Vector3(...cameras.portrait.target))
  camera.updateMatrixWorld()
  for (const slot of slots) {
    const door = new THREE.Vector3(0.38, 0.53, 0)
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), slot.rotation ?? 0)
      .add(new THREE.Vector3(slot.x, 0, slot.z)).project(camera)
    assert.ok(Math.abs(door.x) < 0.94 && Math.abs(door.y) < 0.94, `${slot.no} stays in frame`)
  }
})

test('桂园 keeps the existing order with the whole left row translated towards the window', () => {
  const layout = roomLayout('guiyuan')
  assert.deepEqual(layout.order, ['D1', 1, 2, 3, 4, 5, 6, 7, 'D2'])
  assert.deepEqual(layout.slots.filter(slot => slot.x < 0).map(({ no, z }) => [no, z]), [['D2', 2.4], [7, 1.35], [6, 0.3], [5, -0.75]])
  assert.deepEqual(layout.slots.filter(slot => slot.x > 0).map(slot => slot.z), [2.7, 1.65, 0.6, -0.45, -1.5])
})

test('hinges ease from their current angle, settle exactly, and honor reduced motion', () => {
  assert.equal(propAngle(0, 1, 0, 0.42), 0)
  assert.equal(propAngle(0, 1, 0.42, 0.42), 1)
  assert.ok(propAngle(0, 1, 0.1, 0.42) < 0.1 / 0.42)
  const partial = propAngle(0, 1, 0.26, 0.42)
  assert.equal(propAngle(partial, 0, 0, 0.42), partial)
  assert.equal(propAngle(partial, 0, 0.05, 0.42, true), 0)
})
