const guiyuanSlots = [
  { no: 'D1', kind: 'dryer', x: 1.42, z: 2.7 },
  { no: 1, kind: 'washer', x: 1.42, z: 1.65 },
  { no: 2, kind: 'washer', x: 1.42, z: 0.6 },
  { no: 3, kind: 'washer', x: 1.42, z: -0.45 },
  { no: 4, kind: 'washer', x: 1.42, z: -1.5 },
  { no: 'D2', kind: 'dryer', x: -1.42, z: 2.4 },
  { no: 7, kind: 'washer', x: -1.42, z: 1.35 },
  { no: 6, kind: 'washer', x: -1.42, z: 0.3 },
  { no: 5, kind: 'washer', x: -1.42, z: -0.75 },
]

// Positive Z points towards the entrance. The last dryer faces down the aisle.
const liuyuanSlots = [
  { no: 'D1', kind: 'dryer', x: -1.25, z: 2.44 },
  { no: 1, kind: 'washer', x: -1.25, z: 1.59 },
  { no: 2, kind: 'washer', x: -1.25, z: 0.76 },
  { no: 3, kind: 'washer', x: -1.25, z: -0.07 },
  { no: 4, kind: 'washer', x: -1.25, z: -0.9 },
  { no: 5, kind: 'washer', x: -1.25, z: -1.73 },
  { no: 'D2', kind: 'dryer', x: 1.1, z: -1.92, facing: 1, rotation: -Math.PI / 2 - 0.1, wallDistance: 0.62 },
]

export const LIUYUAN_ROOM = {
  width: 3.62, height: 2.58, back: -2.54, entrance: 4.54,
  window: { width: 1.24, height: 1.19, x: 0.56, y: 1.59 },
}

const layouts = {
  guiyuan: {
    slots: guiyuanSlots,
    order: ['D1', 1, 2, 3, 4, 5, 6, 7, 'D2'],
    orientation: '站在门口向里看 · 右手边 D1·1–4 · 左手边 开水机·D2·5–7',
    cameras: {
      portrait: { pos: [0, 1.72, 4.3], target: [0, 0.74, -1.3], fov: 72 },
      landscape: { pos: [0, 1.9, 4.2], target: [0, 0.8, -0.8], fov: 58 },
    },
  },
  liuyuan: {
    slots: liuyuanSlots,
    order: liuyuanSlots.map(slot => slot.no),
    orientation: '从门口向里看 · 左侧 D1·1–5 · 右后角 D2',
    preview: true,
    cameras: {
      portrait: { pos: [1.05, 1.68, 4.78], target: [-0.92, 1.04, -0.78], fov: 86 },
      landscape: { pos: [1.04, 1.67, 3.72], target: [-0.47, 1.02, -0.62], fov: 64 },
    },
  },
}

export function roomLayout(code) {
  return Object.hasOwn(layouts, code) ? layouts[code] : null
}

export function unboundRoomSlot(slot) {
  const name = `${slot.no}${typeof slot.no === 'number' ? '号' : ' '}${slot.kind === 'dryer' ? '烘干机' : '洗衣机'}`
  return { state: 'unknown', availabilityLabel: '机位尚未绑定', name, machineId: '', kind: slot.kind, layoutOnly: true }
}
