import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

// 简单轮廓保留袖子、领口、裤腿。无逐顶点模拟，所有机位共享几何。
const outlines = {
  shirt: [[-.27,.53],[-.58,.42],[-.79,.12],[-.55,-.04],[-.4,.16],[-.4,-.53],[.4,-.53],[.4,.16],[.55,-.04],[.79,.12],[.58,.42],[.27,.53],[.18,.35],[0,.29],[-.18,.35]],
  trousers: [[-.39,.53],[-.44,-.5],[-.1,-.54],[0,.1],[.1,-.54],[.44,-.5],[.39,.53]],
}
// 两种衣物共用一张本地生成的小图，保留领边、衣摆、腰头和布料折痕。
function makeFabricTexture() {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = 512
  canvas.height = 256
  const ctx = canvas.getContext('2d')
  for (let panel = 0; panel < 2; panel++) {
    ctx.save()
    ctx.translate(panel * 256, 0)
    ctx.beginPath()
    ctx.rect(0, 0, 256, 256)
    ctx.clip()
    ctx.fillStyle = '#dfdcd5'
    ctx.fillRect(0, 0, 256, 256)
    // 各条褶皱由一宽一窄的暗面和受光面组成，两端淡出。
    for (const [x, y, angle, length, width] of [
      [80, 107, -.33, 87, 9], [142, 159, .19, 74, 11],
      [185, 102, -.7, 55, 8], [102, 186, -.95, 38, 5],
      [66, 65, .85, 33, 6], [193, 57, -.6, 36, 7]
    ]) {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(angle)
      ctx.scale(width, length)
      const fold = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
      fold.addColorStop(0, 'rgba(57,57,67,.34)')
      fold.addColorStop(1, 'rgba(57,57,67,0)')
      ctx.fillStyle = fold
      ctx.fillRect(-1, -1, 2, 2)
      ctx.restore()
    }
    ctx.strokeStyle = '#aaa7a1'
    ctx.lineWidth = 4
    ctx.beginPath()
    if (panel === 0) {
      ctx.moveTo(89, 33)
      ctx.bezierCurveTo(108, 92, 151, 92, 167, 33)
      ctx.moveTo(63, 216)
      ctx.quadraticCurveTo(130, 224, 190, 216)
    } else {
      ctx.moveTo(65, 44)
      ctx.lineTo(190, 44)
      ctx.moveTo(132, 45)
      ctx.quadraticCurveTo(139, 86, 126, 96)
    }
    ctx.stroke()
    ctx.restore()
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  return texture
}
export function createGarmentGeometry(kind = 'shirt') {
  const points = outlines[kind] || outlines.shirt
  const shape = new THREE.Shape()
  const inset = .09
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i]
    const prev = points[(i + points.length - 1) % points.length]
    const next = points[(i + 1) % points.length]
    const startX = x + (prev[0] - x) * inset, startY = y + (prev[1] - y) * inset
    if (i === 0) shape.moveTo(startX, startY)
    else shape.lineTo(startX, startY)
    shape.quadraticCurveTo(x, y, x + (next[0] - x) * inset, y + (next[1] - y) * inset)
  }
  shape.closePath()
  const geometry = new THREE.ShapeGeometry(shape, 2)
  const position = geometry.attributes.position
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i)
    position.setZ(i, Math.sin(x * 7 + y * 2.4) * .037 + Math.sin(y * 5 - x * 2) * .018)
    geometry.attributes.uv.setXY(i, ((kind === 'trousers' ? 1 : 0) + (x + .85) / 1.7) / 2, (y + .7) / 1.4)
  }
  geometry.computeVertexNormals()
  geometry.name = `garment-${kind}`
  return geometry
}

export function createGarmentAssets() {
  const shirt = createGarmentGeometry('shirt'), trousers = createGarmentGeometry('trousers')
  const material = new THREE.MeshStandardMaterial({ map: makeFabricTexture(), roughness: .94, side: THREE.DoubleSide, vertexColors: true })
  // 三件衣物合为一次绘制；领口背后留空，避免轮廓重叠成碎片。
  const pieces = [
    { geometry: trousers, color: 0x537ba6, at: [-.31,-.31,-.035], scale: [.7,.85,.65], angle: -.35 },
    { geometry: shirt, color: 0xc68a7e, at: [.4,-.1,-.018], scale: [.6,.7,.7], angle: .45 },
    { geometry: shirt, color: 0xd2c3ab, at: [0,.12,.045], scale: [1.05,1.05,.75], angle: -.12 },
  ]
  const geometries = pieces.map(piece => {
    const geometry = piece.geometry.clone()
    const transform = new THREE.Matrix4().compose(new THREE.Vector3(...piece.at),new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,0,1),piece.angle),new THREE.Vector3(...piece.scale))
    geometry.applyMatrix4(transform)
    const color = new THREE.Color(piece.color), colors = new Float32Array(geometry.attributes.position.count * 3)
    for (let i=0;i<colors.length;i+=3) { colors[i]=color.r; colors[i+1]=color.g; colors[i+2]=color.b }
    geometry.setAttribute('color',new THREE.BufferAttribute(colors,3))
    return geometry
  })
  const pile = mergeGeometries(geometries)
  pile.name = 'garment-pile'
  for (const geometry of geometries) geometry.dispose()
  return { shirt, trousers, pile, material, geometries: [shirt,trousers,pile] }
}

export function makeGarmentPile(assets, radius, facing) {
  const mesh = new THREE.Mesh(assets.pile,assets.material)
  mesh.scale.setScalar(radius * 1.25)
  mesh.rotation.y = facing * Math.PI / 2
  return mesh
}
