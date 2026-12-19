"use client"
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { generateFloorPlan, type PlanInput } from "@/lib/floorplan"
import type { HouseScene } from "@/lib/houseScene"

export function House3D({ input }: { input: PlanInput }) {
  const [open, setOpen] = useState(false)
  const [roof, setRoof] = useState(false)
  const [error, setError] = useState("")
  const mountRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<HouseScene | null>(null)
  const roofRef = useRef(false)

  const key = JSON.stringify(input)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => generateFloorPlan(input).model, [key])
  const hasLayout = model.rooms.length > 0

  useEffect(() => {
    if (!open || !hasLayout) return
    let cancelled = false
    import("@/lib/houseScene")
      .then((m) => {
        if (cancelled || !mountRef.current) return
        try {
          const s = m.createHouseScene(mountRef.current, model)
          s.setRoof(roofRef.current)
          sceneRef.current = s
        } catch {
          setError("Your browser could not start 3D graphics (WebGL is not available).")
        }
      })
      .catch(() => setError("Could not load the 3D viewer. Check your connection and try again."))
    return () => {
      cancelled = true
      sceneRef.current?.dispose()
      sceneRef.current = null
    }
  }, [open, hasLayout, model])

  function toggleRoof() {
    const next = !roof
    roofRef.current = next
    setRoof(next)
    sceneRef.current?.setRoof(next)
  }

  const btn = (active = false): CSSProperties => ({
    padding: "7px 12px", fontSize: 13, cursor: "pointer", fontFamily: "IBM Plex Sans", fontWeight: 600,
    border: `1px solid ${active ? "var(--blue)" : "var(--border)"}`,
    background: active ? "var(--blue)" : "white", color: active ? "white" : "var(--ink)",
  })

  return (
    <section className="no-print" style={{ marginBottom: 40 }}>
      <div className="display" style={{ fontSize: 17 }}>3D Model</div>
      <div className="chalk-line" style={{ marginTop: 8, marginBottom: 16 }} />

      {!hasLayout ? (
        <p style={{ fontSize: 14, color: "var(--steel)", margin: 0 }}>
          No 3D model, because the setbacks leave no room to place the house. Try another house type or a bigger plot.
        </p>
      ) : !open ? (
        <button onClick={() => setOpen(true)} style={{ ...btn(true), padding: "10px 18px" }}>View in 3D</button>
      ) : (
        <>
          <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
            <button onClick={() => sceneRef.current?.setView("corner")} style={btn()}>Corner view</button>
            <button onClick={() => sceneRef.current?.setView("top")} style={btn()}>Top view</button>
            <button onClick={toggleRoof} style={btn(roof)}>{roof ? "Roof on" : "Roof off"}</button>
            <button onClick={() => { setOpen(false); setError("") }} style={btn()}>Close</button>
          </div>
          {error ? (
            <p style={{ color: "var(--rust)", fontSize: 14 }}>{error}</p>
          ) : (
            <div ref={mountRef} style={{ width: "100%", height: 460, border: "1px solid var(--border)", background: "var(--concrete)" }} />
          )}
          <p style={{ fontSize: 12, color: "var(--steel)", margin: "10px 0 0", lineHeight: 1.6 }}>
            Drag to rotate, scroll or pinch to zoom, right-drag to pan. Rust floors are rooms below NBC minimums.
          </p>
        </>
      )}
      <p style={{ fontSize: 12, color: "var(--steel)", margin: "6px 0 0", lineHeight: 1.6 }}>
        Simple massing model of the same layout as the floor plan: single storey, 3 m walls. Door and window positions are indicative.
      </p>
    </section>
  )
}