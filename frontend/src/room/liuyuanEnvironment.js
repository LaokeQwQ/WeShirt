import * as THREE from 'three'
import { LIUYUAN_ROOM } from './layouts.js'

export function buildLiuyuanEnvironment(scene, makeTileTexture) {
  const { width, height, back, entrance } = LIUYUAN_ROOM
  const depth = entrance - back
  const center = (back + entrance) / 2
  function tiledPlane(w, h, repeat, { base, grout, vary, roughness }) {
    const map = makeTileTexture({ base, grout, vary })
    map.repeat.set(...repeat)
    const mat = new THREE.MeshStandardMaterial({ map, roughness })
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat)
    mesh.receiveShadow = true
    scene.add(mesh)
    return mesh
  }

  const floor = tiledPlane(width, depth, [width / 2.15, depth / 2.15], {
    base: [207, 195, 172], grout: '#ac9e85', vary: 3, roughness: 0.33,
  })
  floor.rotation.x = -Math.PI / 2
  floor.position.set(0, 0, center)

  // Front-side wall surfaces leave the room visible during a full orbit.
  const wall = tiledPlane(depth, height, [depth / 2.56, height / 1.72], {
    base: [200, 188, 162], grout: '#b0a58e', vary: 3, roughness: 0.38,
  })
  wall.rotation.y = Math.PI / 2
  wall.position.set(-width / 2, height / 2, center)
  const rightWall = wall.clone()
  rightWall.position.x = width / 2
  rightWall.rotation.y = -Math.PI / 2
  scene.add(rightWall)

  const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), new THREE.MeshStandardMaterial({ color: 0xe0dcd0, roughness: 0.64 }))
  ceiling.rotation.x = Math.PI / 2
  ceiling.position.set(0, height, center)
  scene.add(ceiling)

  const metal = new THREE.MeshStandardMaterial({ color: 0x919186, roughness: 0.53, metalness: 0.35 })
  const beam = new THREE.Mesh(new THREE.BoxGeometry(width, 0.1, 0.12), metal)
  beam.position.set(0, height - 0.055, entrance)
  scene.add(beam)
  for (const x of [-width / 2 + 0.065, width / 2 - 0.065]) {
    const jamb = new THREE.Mesh(new THREE.BoxGeometry(0.13, height, 0.13), metal)
    jamb.position.set(x, height / 2, entrance)
    scene.add(jamb)
  }

  const casing = new THREE.MeshStandardMaterial({ color: 0xb5b2a6, roughness: 0.45 })
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff5dd })
  for (const z of [-1.3, 1.36]) {
    const fixture = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.05, 0.84), casing)
    fixture.position.set(0.45, height - 0.025, z)
    scene.add(fixture)
    const diffuser = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.8), lamp)
    diffuser.rotation.x = Math.PI / 2
    diffuser.position.set(0.45, height - 0.051, z)
    scene.add(diffuser)
  }

  // Pair of printed notices above the dosing dispensers.
  const canvas = document.createElement('canvas')
  canvas.width = 384
  canvas.height = 240
  const ink = canvas.getContext('2d')
  ink.fillStyle = '#c3b49c'
  ink.fillRect(0, 0, 384, 240)
  for (const [x, heading, shade] of [[4, '洗衣须知', '#617b8f'], [198, '使用说明', '#9c7847']]) {
    ink.fillStyle = '#f1ede2'
    ink.fillRect(x, 3, 182, 234)
    ink.fillStyle = shade
    ink.fillRect(x + 8, 11, 166, 42)
    ink.fillStyle = '#fff'
    ink.font = 'bold 24px sans-serif'
    ink.textAlign = 'center'
    ink.fillText(heading, x + 91, 41)
    ink.fillStyle = '#615a50'
    ink.font = '17px sans-serif'
    ink.fillText('请及时取走衣物', x + 91, 93)
    ink.fillText('请保持洗衣房整洁', x + 91, 128)
    ink.fillText('请按机器说明操作', x + 91, 163)
  }
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  const notices = new THREE.Mesh(new THREE.PlaneGeometry(0.84, 0.51), new THREE.MeshStandardMaterial({ map, roughness: 0.68 }))
  notices.rotation.y = Math.PI / 2
  notices.position.set(-width / 2 + 0.014, 1.99, -0.24)
  scene.add(notices)

  // Recessed drain covers along the open side of the aisle.
  const drainMaterial = new THREE.MeshStandardMaterial({ color: 0x706d60, metalness: 0.65, roughness: 0.56 })
  const drainGeometry = new THREE.BoxGeometry(0.035, 0.003, 0.005)
  for (const z of [-0.56, 0.7]) {
    for (let row = -2; row <= 2; row++) {
      const drain = new THREE.Mesh(drainGeometry, drainMaterial)
      drain.position.set(1.29, 0.002, z + row * 0.009)
      scene.add(drain)
    }
  }
}
