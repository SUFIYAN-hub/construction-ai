export type HouseType = "detached" | "semi-detached" | "row"

export interface PlanInput {
  plotLength: number // depth: from the road side to the back of the plot (m)
  plotWidth: number // frontage: the side facing the road (m)
  bedrooms: number
  bathrooms: number
  hasKitchen: boolean
  roadWidth: number // representative width of the road the plot fronts (m)
  houseType: HouseType
}

export interface Check {
  label: string
  status: "pass" | "fail" | "info"
  detail: string
  clause: string
}

export interface ModelRoom {
  name: string
  short: string
  kind: "bedroom" | "living" | "kitchen" | "bathroom"
  x: number // metres from the left edge of the plot
  y: number // metres from the rear edge of the plot (the road is at y = plotLength)
  w: number
  h: number
  ok: boolean // meets the NBC minimums
}

export interface Opening {
  kind: "door" | "window"
  orient: "h" | "v" // h: wall runs along x at y; v: wall runs along y at x
  x: number // start (lower coordinate) in metres from the left edge of the plot
  y: number // start in metres from the rear edge of the plot
  len: number
  sill: number // height of the bottom edge above the floor
  height: number
  into?: "N" | "S" | "E" | "W" // door swing direction (into the room it belongs to)
}

export interface HouseModel {
  plotWidth: number
  plotLength: number
  buildable: { x: number; y: number; w: number; h: number } | null
  rooms: ModelRoom[]
  passage: { x: number; y: number; w: number; h: number } | null
  openings: Opening[]
}

export interface PlanResult {
  svg: string
  checks: Check[]
  notes: string
  model: HouseModel
}

type RoomKind = "bedroom" | "living" | "kitchen" | "bathroom"
interface RoomSpec { name: string; short: string; kind: RoomKind; area: number }
interface PlacedRoom extends RoomSpec { x: number; y: number; w: number; h: number }
interface Setbacks { front: number; rear: number; left: number; right: number }
interface Services { x: number; y: number; w: number; h: number; gapX: number; gapW: number }

// Minimums from NBC 2016 Part 3, Clause 12 (the stricter single-room reading for habitable rooms;
// bathroom = combined bath + water-closet).
const RULES: Record<RoomKind, { minArea: number; minWidth: number; clause: string }> = {
  bedroom: { minArea: 9.5, minWidth: 2.4, clause: "NBC 2016 Cl.12.2.2" },
  living: { minArea: 9.5, minWidth: 2.4, clause: "NBC 2016 Cl.12.2.2" },
  kitchen: { minArea: 5.0, minWidth: 1.8, clause: "NBC 2016 Cl.12.3.2" },
  bathroom: { minArea: 2.8, minWidth: 1.2, clause: "NBC 2016 Cl.12.4.2" },
}

const MAX_SCALE_UP = 1.5 // rooms never grow beyond 1.5x their comfortable target size
const BATH_AREA = 3.5
const BATH_DEPTH = 2.2 // bathrooms sit in a passage band of this depth

const f1 = (v: number) => Math.floor(v * 10 + 1e-9) / 10 // round DOWN to 1 decimal (conservative)
const sum = (rooms: RoomSpec[]) => rooms.reduce((t, r) => t + r.area, 0)

export function getSetbacks(i: Pick<PlanInput, "plotLength" | "plotWidth" | "roadWidth" | "houseType">): Setbacks {
  // Cl.8.2.1.1 front open space by road width
  const front = i.roadWidth <= 7.5 ? 1.5 : i.roadWidth <= 18 ? 3 : i.roadWidth <= 30 ? 4.5 : 6
  // Cl.8.2.1.2 rear open space (reduced for shallow plots)
  const rear = i.plotLength < 9 ? 1.5 : 3
  // Cl.8.2.1.3 side open spaces
  let left = 3
  let right = 3
  if (i.houseType === "row") {
    left = 0
    right = 0
  } else if (i.houseType === "semi-detached") {
    left = 0
    right = i.plotWidth < 9 ? 1.5 : 3
  } else if (i.plotWidth < 12) {
    left = 1.5 // one side may be reduced on frontages under 12 m
  }
  return { front, rear, left, right }
}

function buildRooms(bedrooms: number, bathrooms: number, hasKitchen: boolean) {
  const front: RoomSpec[] = [{ name: "Living / dining", short: "Living", kind: "living", area: 16 }]
  if (hasKitchen) front.push({ name: "Kitchen", short: "Kitchen", kind: "kitchen", area: 7.5 })

  const beds: RoomSpec[] = []
  for (let i = 0; i < bedrooms; i++) {
    beds.push({
      name: i === 0 ? "Master bedroom" : `Bedroom ${i + 1}`,
      short: i === 0 ? "Master" : `Bed ${i + 1}`,
      kind: "bedroom",
      area: i === 0 ? 13 : 11,
    })
  }
  const baths: RoomSpec[] = []
  for (let i = 0; i < bathrooms; i++) {
    baths.push({ name: `Bathroom ${i + 1}`, short: `Bath ${i + 1}`, kind: "bathroom", area: BATH_AREA })
  }
  return { front, beds, baths }
}

function placeBand(rooms: RoomSpec[], x0: number, y0: number, width: number, depth: number): PlacedRoom[] {
  const bandArea = sum(rooms)
  let x = x0
  return rooms.map((r) => {
    const w = (width * r.area) / bandArea
    const placed = { ...r, x, y: y0, w, h: depth }
    x += w
    return placed
  })
}


function freeIntervals(lo: number, hi: number, blocked: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  let cur = lo
  for (const b of [...blocked].sort((a, c) => a[0] - c[0])) {
    if (b[0] > cur + 1e-6) out.push([cur, b[0]])
    cur = Math.max(cur, b[1])
  }
  if (hi > cur + 1e-6) out.push([cur, hi])
  return out
}

// Start coordinate for an opening of `len` inside the widest free interval within [lo, hi], or null.
function pickSpot(intervals: [number, number][], lo: number, hi: number, len: number): number | null {
  let best: { start: number; width: number } | null = null
  for (const [a, b] of intervals) {
    const s = Math.max(a, lo) + 0.02
    const e = Math.min(b, hi) - 0.02
    if (e - s >= len && (!best || e - s > best.width)) best = { start: (s + e) / 2 - len / 2, width: e - s }
  }
  return best ? best.start : null
}

function buildOpenings(placed: PlacedRoom[], services: Services | null, plotWidth: number): Opening[] {
  const out: Opening[] = []
  if (!placed.length) return out
  const minX = Math.min(...placed.map((r) => r.x))
  const maxX = Math.max(...placed.map((r) => r.x + r.w))
  const leftOpen = minX > 1.0 // open space beside the house, so side windows are allowed
  const rightOpen = plotWidth - maxX > 1.0
  const baths = placed.filter((r) => r.kind === "bathroom")
  const passFree = services
    ? freeIntervals(services.x, services.x + services.w, baths.map((b): [number, number] => [b.x, b.x + b.w]))
    : null

  const door = (orient: "h" | "v", x: number, y: number, len: number, into: "N" | "S" | "E" | "W") =>
    out.push({ kind: "door", orient, x, y, len, sill: 0, height: 2.1, into })
  const win = (orient: "h" | "v", x: number, y: number, len: number, sill = 0.9, height = 1.2) =>
    out.push({ kind: "window", orient, x, y, len, sill, height })
  const sideWindows = (r: PlacedRoom, len: number, sill?: number, height?: number) => {
    const l = Math.min(len, r.h - 0.8)
    if (l < 0.5) return
    if (leftOpen && Math.abs(r.x - minX) < 1e-6) win("v", r.x, r.y + (r.h - l) / 2, l, sill, height)
    if (rightOpen && Math.abs(r.x + r.w - maxX) < 1e-6) win("v", r.x + r.w, r.y + (r.h - l) / 2, l, sill, height)
  }

  const hasLiving = placed.some((r) => r.kind === "living")
  for (const r of placed) {
    if (r.kind === "bedroom") {
      for (const dl of [0.9, 0.8, 0.75]) {
        const spot = pickSpot(passFree ?? [[r.x, r.x + r.w]], r.x, r.x + r.w, dl)
        if (spot !== null) {
          door("h", spot, r.y + r.h, dl, "N")
          break
        }
      }
      const wl = Math.min(1.5, r.w - 0.8)
      if (wl >= 0.6) win("h", r.x + (r.w - wl) / 2, r.y, wl)
      sideWindows(r, 1.2)
    } else if (r.kind === "bathroom") {
      const end = r.x + r.w
      const east = passFree?.find(([a, b]) => Math.abs(a - end) < 1e-6 && b - a >= 0.8)
      const west = passFree?.find(([a, b]) => Math.abs(b - r.x) < 1e-6 && b - a >= 0.8)
      const dy = r.y + (r.h - 0.75) / 2
      if (east) door("v", end, dy, 0.75, "W")
      else if (west) door("v", r.x, dy, 0.75, "E")
      else door("h", r.x + (r.w - 0.75) / 2, r.y + r.h, 0.75, "N")
      sideWindows(r, 0.6, 1.5, 0.6)
    } else if (r.kind === "living") {
      const ys = r.y + r.h
      if (r.w >= 2.0) door("h", r.x + 0.5, ys, 1.0, "N") // main entrance from the road side
      const from = r.x + 1.8
      const avail = r.x + r.w - 0.4 - from
      if (avail >= 1.0) {
        const wl = Math.min(1.8, avail)
        win("h", from + (avail - wl) / 2, ys, wl)
      }
      const spot = passFree ? pickSpot(passFree, r.x, r.x + r.w, 1.0) : null
      if (spot !== null) door("h", spot, r.y, 1.0, "S")
      sideWindows(r, 1.5)
    } else if (r.kind === "kitchen") {
      const wl = Math.min(1.2, r.w - 0.8)
      if (wl >= 0.6) win("h", r.x + (r.w - wl) / 2, r.y + r.h, wl)
      if (hasLiving && r.h >= 1.2) door("v", r.x, r.y + (r.h - 0.9) / 2, 0.9, "E")
      sideWindows(r, 1.0)
    }
  }
  return out
}

function roomsWithoutDoor(rooms: PlacedRoom[], openings: Opening[]): string[] {
  const E = 1e-6
  const doors = openings.filter((o) => o.kind === "door")
  return rooms
    .filter(
      (r) =>
        !doors.some((d) =>
          d.orient === "h"
            ? (Math.abs(d.y - r.y) < E || Math.abs(d.y - (r.y + r.h)) < E) && d.x >= r.x - E && d.x + d.len <= r.x + r.w + E
            : (Math.abs(d.x - r.x) < E || Math.abs(d.x - (r.x + r.w)) < E) && d.y >= r.y - E && d.y + d.len <= r.y + r.h + E
        )
    )
    .map((r) => r.name)
}

function openingSvg(o: Opening, pad: number, scale: number): string {
  const px = (m: number) => pad + m * scale
  const x1 = px(o.x)
  const y1 = px(o.y)
  const x2 = o.orient === "h" ? px(o.x + o.len) : x1
  const y2 = o.orient === "v" ? px(o.y + o.len) : y1
  const n = (v: number) => v.toFixed(1)
  const parts: string[] = [
    `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="#F1EEE7" stroke-width="3.5"/>`,
  ]
  if (o.kind === "window") {
    const d = 1.6
    if (o.orient === "h") {
      parts.push(`<line x1="${n(x1)}" y1="${n(y1 - d)}" x2="${n(x2)}" y2="${n(y2 - d)}" stroke="#1E4FBF" stroke-width="1"/>`)
      parts.push(`<line x1="${n(x1)}" y1="${n(y1 + d)}" x2="${n(x2)}" y2="${n(y2 + d)}" stroke="#1E4FBF" stroke-width="1"/>`)
    } else {
      parts.push(`<line x1="${n(x1 - d)}" y1="${n(y1)}" x2="${n(x2 - d)}" y2="${n(y2)}" stroke="#1E4FBF" stroke-width="1"/>`)
      parts.push(`<line x1="${n(x1 + d)}" y1="${n(y1)}" x2="${n(x2 + d)}" y2="${n(y2)}" stroke="#1E4FBF" stroke-width="1"/>`)
    }
    return parts.join("")
  }
  // door: leaf hinged at the start of the opening, swinging into the room
  const L = o.len * scale
  const dir = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] }[o.into ?? "S"]
  const leafX = x1 + dir[0] * L
  const leafY = y1 + dir[1] * L
  const e1 = [x2 - x1, y2 - y1]
  const e2 = [leafX - x1, leafY - y1]
  const sweep = e1[0] * e2[1] - e1[1] * e2[0] > 0 ? 1 : 0
  parts.push(`<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(leafX)}" y2="${n(leafY)}" stroke="#211F1B" stroke-width="1.2"/>`)
  parts.push(`<path d="M ${n(x2)} ${n(y2)} A ${n(L)} ${n(L)} 0 0 ${sweep} ${n(leafX)} ${n(leafY)}" fill="none" stroke="#8C887E" stroke-width="0.8"/>`)
  return parts.join("")
}

function drawSvg(
  input: PlanInput,
  env: { x: number; y: number; w: number; h: number },
  placed: PlacedRoom[],
  failing: Set<string>,
  buildable: boolean,
  services: Services | null,
  openings: Opening[]
): string {
  const pad = 40
  const scale = Math.min(34, 560 / input.plotWidth, 560 / input.plotLength)
  const W = input.plotWidth * scale
  const H = input.plotLength * scale
  const roadH = 24
  const vbW = W + pad * 2
  const vbH = H + pad * 2 + roadH + 50
  const n = (v: number) => v.toFixed(1)
  const sx = (m: number) => n(pad + m * scale)

  const p: string[] = []
  // the whole plot is tinted (required open space); the buildable area is drawn clear on top of it
  p.push(`<rect x="${pad}" y="${pad}" width="${n(W)}" height="${n(H)}" fill="#E9EEF8" stroke="#8C887E" stroke-width="1.5"/>`)
  if (buildable) {
    p.push(
      `<rect x="${sx(env.x)}" y="${sx(env.y)}" width="${n(env.w * scale)}" height="${n(env.h * scale)}" fill="#FAF9F5" stroke="#1E4FBF" stroke-width="1" stroke-dasharray="5 4"/>`
    )
  }

  // road along the front (bottom edge)
  const roadY = pad + H + 8
  p.push(`<rect x="${pad}" y="${n(roadY)}" width="${n(W)}" height="${roadH}" fill="#8C887E" fill-opacity="0.3"/>`)
  p.push(
    `<text x="${n(pad + W / 2)}" y="${n(roadY + roadH / 2 + 4)}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="10" fill="#211F1B">ROAD</text>`
  )

  // plot dimensions
  p.push(
    `<text x="${n(pad + W / 2)}" y="${pad - 14}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" fill="#8C887E">${input.plotWidth} m</text>`
  )
  p.push(
    `<text x="${pad - 16}" y="${n(pad + H / 2)}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" fill="#8C887E" transform="rotate(-90 ${pad - 16} ${n(pad + H / 2)})">${input.plotLength} m</text>`
  )

  // passage band behind the bathrooms
  if (services) {
    p.push(
      `<rect x="${sx(services.x)}" y="${sx(services.y)}" width="${n(services.w * scale)}" height="${n(services.h * scale)}" fill="#FAF9F5" stroke="#8C887E" stroke-width="1"/>`
    )
    if (services.gapW * scale >= 56) {
      p.push(
        `<text x="${n(pad + (services.gapX + services.gapW / 2) * scale)}" y="${n(pad + (services.y + services.h / 2) * scale + 3)}" text-anchor="middle" font-family="IBM Plex Sans, sans-serif" font-size="10" font-style="italic" fill="#8C887E">Passage</text>`
      )
    }
  }

  for (const r of placed) {
    const bad = failing.has(r.name)
    const wpx = r.w * scale
    const cx = pad + r.x * scale + wpx / 2
    const cy = pad + r.y * scale + (r.h * scale) / 2
    p.push(
      `<rect x="${sx(r.x)}" y="${sx(r.y)}" width="${n(wpx)}" height="${n(r.h * scale)}" fill="${bad ? "#F3DDD2" : "#F1EEE7"}" stroke="${bad ? "#B5502A" : "#211F1B"}" stroke-width="1.5"/>`
    )
    p.push(
      `<text x="${n(cx)}" y="${n(cy - 3)}" text-anchor="middle" font-family="IBM Plex Sans, sans-serif" font-size="11" font-weight="600" fill="#211F1B">${r.short}</text>`
    )
    if (wpx >= 40) {
      p.push(
        `<text x="${n(cx)}" y="${n(cy + 11)}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9" fill="#8C887E">${f1(r.w).toFixed(1)}×${f1(r.h).toFixed(1)}</text>`
      )
    }
  }

  for (const o of openings) p.push(openingSvg(o, pad, scale))

  const ly = roadY + roadH + 18
  p.push(`<text x="${pad}" y="${n(ly)}" font-family="IBM Plex Sans, sans-serif" font-size="10" fill="#8C887E">Blue-tinted margin = open space required by setbacks</text>`)
  p.push(`<text x="${pad}" y="${n(ly + 14)}" font-family="IBM Plex Sans, sans-serif" font-size="10" fill="#8C887E">Rust-tinted rooms are below NBC minimums · sizes in metres</text>`)
  p.push(`<text x="${pad}" y="${n(ly + 28)}" font-family="IBM Plex Sans, sans-serif" font-size="10" fill="#8C887E">Door and window positions are indicative, not a final design</text>`)

  return `<svg viewBox="0 0 ${n(vbW)} ${n(vbH)}" width="100%" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Floor plan">${p.join("")}</svg>`
}

export function generateFloorPlan(input: PlanInput): PlanResult {
  const sb = getSetbacks(input)
  const env = {
    x: sb.left,
    y: sb.rear,
    w: input.plotWidth - sb.left - sb.right,
    h: input.plotLength - sb.rear - sb.front,
  }
  const buildable = env.w > 0 && env.h > 0
  const checks: Check[] = []

  checks.push(
    input.roadWidth >= 6
      ? { label: "Access road", status: "pass", detail: "The plot fronts a road of at least 6 m, the minimum for development.", clause: "NBC 2016 Cl.4.3" }
      : { label: "Access road", status: "fail", detail: "Development is not permitted unless the plot is reached by a public street of at least 6 m.", clause: "NBC 2016 Cl.4.3" }
  )
  checks.push({
    label: "Setbacks applied",
    status: buildable ? "pass" : "fail",
    detail: `Front ${sb.front} m, rear ${sb.rear} m, left ${sb.left} m, right ${sb.right} m (${input.houseType}).`,
    clause: "NBC 2016 Cl.8.2.1",
  })
  checks.push({
    label: "Height assumption",
    status: "info",
    detail: "Setbacks assume a building up to 7 m high. Taller buildings need larger side and rear open spaces.",
    clause: "NBC 2016 Table 4",
  })

  const { front, beds, baths } = buildRooms(input.bedrooms, input.bathrooms, input.hasKitchen)
  const hs = baths.length > 0 ? BATH_DEPTH : 0
  const roomArea = sum(beds) + sum(front)
  const availH = env.h - hs
  const canPlace = env.w > 0 && availH > 0

  const placed: PlacedRoom[] = []
  let services: Services | null = null
  let scaleFactor = 1
  let bathOverflow = false
  let bathUnplaced = 0
  const bandArea = canPlace ? env.w * availH : 0

  if (canPlace) {
    scaleFactor = Math.min(MAX_SCALE_UP, bandArea / roomArea)
    const k = Math.sqrt((roomArea * scaleFactor) / bandArea)
    const fw = env.w * k
    const fhRooms = availH * k
    const x0 = input.houseType === "detached" ? env.x + (env.w - fw) / 2 : env.x
    let y = env.y + env.h - (fhRooms + hs) // house sits toward the road, garden behind

    const bedDepth = beds.length ? (fhRooms * sum(beds)) / roomArea : 0
    const frontDepth = (fhRooms * sum(front)) / roomArea

    const bedPlaced = beds.length ? placeBand(beds, x0, y, fw, bedDepth) : []
    y += bedDepth

    const bathPlaced: PlacedRoom[] = []
    if (baths.length) {
      const bw = BATH_AREA / BATH_DEPTH
      let prevEnd = x0
      // extra bathrooms are shared out between the bedrooms in turn, so no bedroom's door gets blocked
      const nBeds = bedPlaced.length
      const order = baths
        .map((b, i) => ({ b, g: nBeds ? i % nBeds : 0, k: nBeds ? Math.floor(i / nBeds) : i }))
        .sort((p, q) => p.g - q.g || p.k - q.k)
      for (const { b, g } of order) {
        const x = Math.max(bedPlaced[g]?.x ?? x0, prevEnd)
        if (x + bw > x0 + fw + 1e-6) {
          bathUnplaced++ // never draw a bathroom outside the house
          continue
        }
        bathPlaced.push({ ...b, x, y, w: bw, h: BATH_DEPTH })
        prevEnd = x + bw
      }
      bathPlaced.forEach((b, i) => {
        b.name = `Bathroom ${i + 1}`
        b.short = `Bath ${i + 1}`
      })
      bathOverflow = bathUnplaced > 0
      services = { x: x0, y, w: fw, h: BATH_DEPTH, gapX: prevEnd, gapW: Math.max(0, x0 + fw - prevEnd) }
      y += BATH_DEPTH
    }

    const frontPlaced = placeBand(front, x0, y, fw, frontDepth)
    placed.push(...bedPlaced, ...bathPlaced, ...frontPlaced)
  }

  const failing = new Set<string>()
  for (const r of placed) {
    const rule = RULES[r.kind]
    const area = f1(r.w * r.h)
    const width = f1(Math.min(r.w, r.h))
    const ok = area >= rule.minArea && width >= rule.minWidth
    if (!ok) failing.add(r.name)
    checks.push({
      label: r.name,
      status: ok ? "pass" : "fail",
      detail: `${area.toFixed(1)} sq m, ${width.toFixed(1)} m wide (minimum ${rule.minArea} sq m, ${rule.minWidth} m).`,
      clause: rule.clause,
    })
  }

  if (!canPlace) {
    checks.push({
      label: "Fit on plot",
      status: "fail",
      detail: "These setbacks leave too little buildable area for this room list. Try a row or semi-detached house type, or check your local byelaws.",
      clause: "NBC 2016 Cl.8.2.1",
    })
  } else {
    if (bathOverflow) {
      checks.push({
        label: "Bathroom fit",
        status: "fail",
        detail: `${bathUnplaced} of ${baths.length} bathroom${baths.length === 1 ? "" : "s"} could not fit in the house width and ${bathUnplaced === 1 ? "is" : "are"} not drawn. Reduce the bathroom count or use a wider plot or a row type.`,
        clause: "NBC 2016 Cl.12.4.2",
      })
    }
    if (scaleFactor < 1) {
      checks.push({
        label: "Fit on plot",
        status: failing.size > 0 ? "fail" : "info",
        detail:
          `Bedrooms, living and kitchen need about ${Math.round(roomArea)} sq m, but only ${Math.round(bandArea)} sq m is left` +
          `${baths.length ? " after the bathroom passage" : ""} inside the ${input.houseType} setbacks. ` +
          `${input.houseType === "row" ? "Try fewer rooms, a bigger plot, or a second floor." : "Try a row or semi-detached type, fewer rooms, or a second floor."}`,
        clause: "NBC 2016 Cl.8.2.1",
      })
    }
  }

  const openings = buildOpenings(placed, services, input.plotWidth)
  const sealed = roomsWithoutDoor(placed, openings)
  if (sealed.length) {
    checks.push({
      label: "Door access",
      status: "fail",
      detail: `${sealed.join(", ")} would have no door, because the bathrooms leave no gap in the passage. Try fewer bathrooms or a wider plot.`,
      clause: "Layout rule (not an NBC clause)",
    })
  }

  const problems = checks.filter((c) => c.status === "fail").map((c) => c.label)
  const notes =
    `Single-storey layout, ${input.houseType} house. Setbacks: front ${sb.front} m, rear ${sb.rear} m, left ${sb.left} m, right ${sb.right} m. ` +
    (buildable ? `Buildable area about ${Math.round(env.w * env.h)} sq m. ` : "No buildable area remains after setbacks. ") +
    (problems.length ? `NBC checks that fail: ${problems.join(", ")}.` : "All NBC checks in the layout pass.")

  const model: HouseModel = {
    plotWidth: input.plotWidth,
    plotLength: input.plotLength,
    buildable: buildable ? { ...env } : null,
    rooms: placed.map((r) => ({
      name: r.name, short: r.short, kind: r.kind, x: r.x, y: r.y, w: r.w, h: r.h, ok: !failing.has(r.name),
    })),
    passage: services ? { x: services.x, y: services.y, w: services.w, h: services.h } : null,
    openings,
  }

  return { svg: drawSvg(input, env, placed, failing, buildable, services, model.openings), checks, notes, model }
}

export function parseChecks(json: string | null | undefined): Check[] {
  if (!json) return []
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? (v as Check[]) : []
  } catch {
    return []
  }
}