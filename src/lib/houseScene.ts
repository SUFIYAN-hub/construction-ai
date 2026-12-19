import * as THREE from "three"
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import type { HouseModel } from "./floorplan"

const WALL_H = 3 // metres, assumed storey height
const WALL_T = 0.15 // metres

export interface HouseScene {
  setRoof(on: boolean): void
  setView(view: "top" | "corner"): void
  dispose(): void
}

function labelTexture(line1: string, line2: string): THREE.CanvasTexture {
  const c = document.createElement("canvas")
  c.width = 512
  c.height = 256
  const g = c.getContext("2d")!
  g.textAlign = "center"
  g.fillStyle = "#211F1B"
  g.font = "600 64px 'IBM Plex Sans', sans-serif"
  g.fillText(line1, 256, line2 ? 112 : 150)
  if (line2) {
    g.fillStyle = "#6B675E"
    g.font = "44px 'IBM Plex Mono', monospace"
    g.fillText(line2, 256, 182)
  }
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 4
  return t
}

export function createHouseScene(container: HTMLElement, model: HouseModel): HouseScene {
  const pw = model.plotWidth
  const pl = model.plotLength
  const size = Math.max(pw, pl)

  const renderer = new THREE.WebGLRenderer({ antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  container.appendChild(renderer.domElement)
  renderer.domElement.style.display = "block"
  renderer.domElement.style.width = "100%"
  renderer.domElement.style.height = "100%"

  const scene = new THREE.Scene()
  scene.background = new THREE.Color("#E7E3DB")

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 600)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.maxPolarAngle = Math.PI / 2 - 0.02
  controls.minDistance = 3
  controls.maxDistance = size * 4

  scene.add(new THREE.HemisphereLight("#FFFFFF", "#C9C4B8", 1.5))
  const sun = new THREE.DirectionalLight("#FFFFFF", 1.6)
  sun.position.set(pw, size * 1.5, pl * 1.2)
  scene.add(sun)

  // Everything is built in plot coordinates (x across, y from the rear), then centred.
  const world = new THREE.Group()
  world.position.set(-pw / 2, 0, -pl / 2)
  scene.add(world)

  const flat = (x: number, y: number, w: number, h: number, color: string, lift: number) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ color, roughness: 1 }))
    m.rotation.x = -Math.PI / 2
    m.position.set(x + w / 2, lift, y + h / 2)
    world.add(m)
    return m
  }

  // Plot (blue tint = open space required by the setbacks), buildable area on top, road in front
  flat(0, 0, pw, pl, "#DCE4F3", 0)
  if (model.buildable) {
    const b = model.buildable
    flat(b.x, b.y, b.w, b.h, "#F6F4EE", 0.005)
    const pts = [
      new THREE.Vector3(b.x, 0.02, b.y), new THREE.Vector3(b.x + b.w, 0.02, b.y),
      new THREE.Vector3(b.x + b.w, 0.02, b.y + b.h), new THREE.Vector3(b.x, 0.02, b.y + b.h),
    ]
    const outline = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({ color: "#1E4FBF", dashSize: 0.5, gapSize: 0.3 })
    )
    outline.computeLineDistances()
    world.add(outline)
  }
  flat(-4, pl, pw + 8, 4, "#8C887E", 0)
  const roadLabel = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 1.2),
    new THREE.MeshBasicMaterial({ map: labelTexture("ROAD", ""), transparent: true, depthWrite: false })
  )
  roadLabel.rotation.x = -Math.PI / 2
  roadLabel.position.set(pw / 2, 0.03, pl + 2)
  world.add(roadLabel)

  // Rooms: floor, label, walls
  const wallMat = new THREE.MeshStandardMaterial({ color: "#FAF9F5", roughness: 0.9 })
  const edgeMat = new THREE.LineBasicMaterial({ color: "#211F1B" })
  const walls = new THREE.Group()
  world.add(walls)

  const glassMat = new THREE.MeshStandardMaterial({ color: "#8FB3E8", transparent: true, opacity: 0.45, roughness: 0.2 })
  const doorMat = new THREE.MeshStandardMaterial({ color: "#8A5A3C", roughness: 0.8 })
  const openings = model.openings

  // axis-aligned slab along a wall line: `a`..`b` along the wall, y0..y1 in height
  const slab = (orient: "h" | "v", c: number, a: number, b: number, y0: number, y1: number, thick: number, mat: THREE.Material, edges: boolean) => {
    if (b - a < 1e-4 || y1 - y0 < 1e-4) return
    const len = b - a
    const geo = orient === "h" ? new THREE.BoxGeometry(len, y1 - y0, thick) : new THREE.BoxGeometry(thick, y1 - y0, len)
    const mesh = new THREE.Mesh(geo, mat)
    const mid = (a + b) / 2
    mesh.position.set(orient === "h" ? mid : c, (y0 + y1) / 2, orient === "h" ? c : mid)
    if (edges) mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgeMat))
    walls.add(mesh)
  }

  // one wall run, with any doors/windows on that line cut out of it
  const wall = (orient: "h" | "v", c: number, a: number, b: number) => {
    const cuts = openings
      .filter((o) => o.orient === orient && Math.abs((orient === "h" ? o.y : o.x) - c) < 0.06)
      .map((o) => ({ o, s: orient === "h" ? o.x : o.y }))
      .filter(({ o, s }) => s < b - 1e-6 && s + o.len > a + 1e-6)
      .sort((p, q) => p.s - q.s)
    let cur = a
    for (const { o, s } of cuts) {
      const s0 = Math.max(a, s)
      const e0 = Math.min(b, s + o.len)
      slab(orient, c, cur, s0, 0, WALL_H, WALL_T, wallMat, true)
      slab(orient, c, s0, e0, 0, o.sill, WALL_T, wallMat, true)
      slab(orient, c, s0, e0, o.sill + o.height, WALL_H, WALL_T, wallMat, true)
      if (o.kind === "window") slab(orient, c, s0, e0, o.sill, o.sill + o.height, 0.04, glassMat, false)
      else slab(orient, c, s0, e0, 0, o.height, 0.06, doorMat, false)
      cur = Math.max(cur, e0)
    }
    slab(orient, c, cur, b, 0, WALL_H, WALL_T, wallMat, true)
  }

  const addOutline = (x: number, y: number, w: number, h: number) => {
    wall("h", y, x - WALL_T / 2, x + w + WALL_T / 2)
    wall("h", y + h, x - WALL_T / 2, x + w + WALL_T / 2)
    wall("v", x, y + WALL_T / 2, y + h - WALL_T / 2)
    wall("v", x + w, y + WALL_T / 2, y + h - WALL_T / 2)
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const grow = (x: number, y: number, w: number, h: number) => {
    minX = Math.min(minX, x); minY = Math.min(minY, y)
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h)
  }

  if (model.passage) {
    const p = model.passage
    flat(p.x, p.y, p.w, p.h, "#FAF9F5", 0.01)
    addOutline(p.x, p.y, p.w, p.h)
    grow(p.x, p.y, p.w, p.h)
  }
  for (const r of model.rooms) {
    flat(r.x, r.y, r.w, r.h, r.ok ? "#EDEAE1" : "#F3DDD2", 0.012)
    addOutline(r.x, r.y, r.w, r.h)
    grow(r.x, r.y, r.w, r.h)
    const lw = Math.min(r.w * 0.9, 3.2)
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(lw, lw / 2),
      new THREE.MeshBasicMaterial({
        map: labelTexture(r.short, `${r.w.toFixed(1)}×${r.h.toFixed(1)}`),
        transparent: true, depthWrite: false,
      })
    )
    label.rotation.x = -Math.PI / 2
    label.position.set(r.x + r.w / 2, 0.04, r.y + r.h / 2)
    world.add(label)
  }

  // Flat roof slab over the whole footprint, hidden until switched on
  const roof = new THREE.Mesh(
    new THREE.BoxGeometry(Math.max(0.1, maxX - minX + 0.3), 0.18, Math.max(0.1, maxY - minY + 0.3)),
    new THREE.MeshStandardMaterial({ color: "#D9D5CB", roughness: 1 })
  )
  roof.position.set((minX + maxX) / 2, WALL_H + 0.09, (minY + maxY) / 2)
  roof.visible = false
  if (model.rooms.length) world.add(roof)

  const setView = (view: "top" | "corner") => {
    controls.target.set(0, 0, 0)
    if (view === "top") camera.position.set(0, size * 1.9, 0.001)
    else camera.position.set(pw * 0.5, size * 0.95, pl * 0.4 + size * 0.55)
    controls.update()
  }
  setView("corner")

  const resize = () => {
    const w = container.clientWidth || 1
    const h = container.clientHeight || 1
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  const ro = new ResizeObserver(resize)
  ro.observe(container)
  resize()

  let raf = 0
  const loop = () => {
    raf = requestAnimationFrame(loop)
    controls.update()
    renderer.render(scene, camera)
  }
  loop()

  return {
    setRoof: (on) => { roof.visible = on },
    setView,
    dispose() {
      cancelAnimationFrame(raf)
      ro.disconnect()
      controls.dispose()
      scene.traverse((o) => {
        const m = o as THREE.Mesh
        if (m.geometry) m.geometry.dispose()
        const mat = m.material as THREE.Material | THREE.Material[] | undefined
        const list = Array.isArray(mat) ? mat : mat ? [mat] : []
        for (const x of list) {
          const map = (x as THREE.MeshBasicMaterial).map
          if (map) map.dispose()
          x.dispose()
        }
      })
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}