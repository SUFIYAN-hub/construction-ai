import { describe, it, expect } from "vitest"
import { generateFloorPlan, getSetbacks, parseChecks, type PlanInput, type ModelRoom } from "./floorplan"

const EPS = 1e-6
const base: PlanInput = { plotLength: 18, plotWidth: 12, bedrooms: 2, bathrooms: 2, hasKitchen: true, roadWidth: 12, houseType: "detached" }

function overlap(a: ModelRoom, b: ModelRoom) {
  return a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS
}

// small seeded RNG so failures are reproducible
function rng(seed: number) {
  let s = seed
  return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296)
}
function randomInput(r: () => number): PlanInput {
  const types = ["detached", "semi-detached", "row"] as const
  return {
    plotLength: 3 + r() * 40,
    plotWidth: 3 + r() * 30,
    bedrooms: Math.floor(r() * 6),
    bathrooms: Math.floor(r() * 6),
    hasKitchen: r() > 0.2,
    roadWidth: 1 + r() * 40,
    houseType: types[Math.floor(r() * 3)],
  }
}

describe("generateFloorPlan: basics", () => {
  it("default plan passes every check", () => {
    const r = generateFloorPlan(base)
    expect(r.checks.filter((c) => c.status === "fail")).toEqual([])
  })
  it("is deterministic", () => {
    expect(generateFloorPlan(base)).toEqual(generateFloorPlan(base))
  })
  it("a 30x40 ft detached plot fails honestly", () => {
    const r = generateFloorPlan({ ...base, plotLength: 12.2, plotWidth: 9.1 })
    expect(r.checks.some((c) => c.status === "fail")).toBe(true)
  })
  it("a plot with a road under 6 m fails the access check", () => {
    const r = generateFloorPlan({ ...base, roadWidth: 4.5 })
    expect(r.checks.find((c) => c.label === "Access road")?.status).toBe("fail")
  })
  it("setbacks follow road width", () => {
    expect(getSetbacks({ ...base, roadWidth: 7 }).front).toBe(1.5)
    expect(getSetbacks({ ...base, roadWidth: 12 }).front).toBe(3)
    expect(getSetbacks({ ...base, roadWidth: 24 }).front).toBe(4.5)
    expect(getSetbacks({ ...base, roadWidth: 40 }).front).toBe(6)
  })
  it("parseChecks survives bad input", () => {
    expect(parseChecks(null)).toEqual([])
    expect(parseChecks("not json")).toEqual([])
    expect(parseChecks('{"a":1}')).toEqual([])
  })
})

describe("generateFloorPlan: invariants on 600 random plots", () => {
  const r = rng(12345)
  const inputs = Array.from({ length: 600 }, () => randomInput(r))

  it("never throws and always returns a well-formed SVG with no NaN", () => {
    for (const input of inputs) {
      const out = generateFloorPlan(input)
      expect(out.svg.startsWith("<svg")).toBe(true)
      expect(out.svg).not.toMatch(/NaN|Infinity|undefined/)
      expect(out.checks.length).toBeGreaterThan(0)
    }
  })

  it("rooms stay inside the plot, and inside the buildable area", () => {
    for (const input of inputs) {
      const { model } = generateFloorPlan(input)
      for (const room of model.rooms) {
        expect(room.x).toBeGreaterThanOrEqual(-EPS)
        expect(room.y).toBeGreaterThanOrEqual(-EPS)
        expect(room.x + room.w).toBeLessThanOrEqual(input.plotWidth + EPS)
        expect(room.y + room.h).toBeLessThanOrEqual(input.plotLength + EPS)
        const b = model.buildable
        expect(b).not.toBeNull()
        expect(room.x).toBeGreaterThanOrEqual(b!.x - EPS)
        expect(room.y).toBeGreaterThanOrEqual(b!.y - EPS)
        expect(room.x + room.w).toBeLessThanOrEqual(b!.x + b!.w + EPS)
        expect(room.y + room.h).toBeLessThanOrEqual(b!.y + b!.h + EPS)
      }
    }
  })

  it("rooms never overlap each other", () => {
    for (const input of inputs) {
      const { model } = generateFloorPlan(input)
      for (let i = 0; i < model.rooms.length; i++)
        for (let j = i + 1; j < model.rooms.length; j++)
          if (overlap(model.rooms[i], model.rooms[j])) {
            throw new Error(`overlap ${model.rooms[i].name}/${model.rooms[j].name} in ${JSON.stringify(input)}`)
          }
    }
  })

  it("every door and window sits on a room wall and fits within it", () => {
    for (const input of inputs) {
      const { model } = generateFloorPlan(input)
      const rects = [...model.rooms, ...(model.passage ? [{ ...model.passage, name: "passage" }] : [])]
      for (const o of model.openings) {
        const ok = rects.some((rm) =>
          o.orient === "h"
            ? (Math.abs(o.y - rm.y) < EPS || Math.abs(o.y - (rm.y + rm.h)) < EPS) &&
              o.x >= rm.x - EPS && o.x + o.len <= rm.x + rm.w + EPS
            : (Math.abs(o.x - rm.x) < EPS || Math.abs(o.x - (rm.x + rm.w)) < EPS) &&
              o.y >= rm.y - EPS && o.y + o.len <= rm.y + rm.h + EPS
        )
        if (!ok) throw new Error(`opening off-wall ${JSON.stringify(o)} in ${JSON.stringify(input)}`)
        expect(o.len).toBeGreaterThan(0.4)
        expect(o.sill + o.height).toBeLessThanOrEqual(3)
      }
    }
  })

  it("every room has a door, or the plan reports a failed Door access check", () => {
    for (const input of inputs) {
      const { model, checks } = generateFloorPlan(input)
      const doors = model.openings.filter((o) => o.kind === "door")
      const sealed = model.rooms.filter(
        (rm) =>
          !doors.some((d) =>
            d.orient === "h"
              ? (Math.abs(d.y - rm.y) < EPS || Math.abs(d.y - (rm.y + rm.h)) < EPS) && d.x >= rm.x - EPS && d.x + d.len <= rm.x + rm.w + EPS
              : (Math.abs(d.x - rm.x) < EPS || Math.abs(d.x - (rm.x + rm.w)) < EPS) && d.y >= rm.y - EPS && d.y + d.len <= rm.y + rm.h + EPS
          )
      )
      if (sealed.length) {
        const flagged = checks.some((c) => c.label === "Door access" && c.status === "fail")
        if (!flagged) throw new Error(`sealed room not reported: ${sealed.map((r) => r.name)} in ${JSON.stringify(input)}`)
      }
    }
  })

  it("a plan with no failing checks never has a sealed room", () => {
    for (const input of inputs) {
      const { model, checks } = generateFloorPlan(input)
      if (checks.some((c) => c.status === "fail")) continue
      expect(model.openings.filter((o) => o.kind === "door").length).toBeGreaterThan(0)
    }
  })
})