/**
 * Measures how often retrieval finds the right NBC row for a question.
 *   npx tsx scripts/eval-rag.ts            -> run the test (writes questions on first run)
 *   npx tsx scripts/eval-rag.ts --rewrite  -> throw away saved questions and write new ones
 *
 * Questions come from two places:
 *   data/eval-questions.json  written by Gemini from each row of data/building-codes.csv (edit freely)
 *   data/eval-extra.json      your own questions: [{ "question": "...", "expected": "Cl.12.2.2" }]
 */
import fs from "fs"
import path from "path"
import { GoogleGenAI } from "@google/genai"
import { withRetry, getModel } from "../src/lib/gemini"

const ROOT = process.cwd()
const CSV = path.join(ROOT, "data", "building-codes.csv")
const GENERATED = path.join(ROOT, "data", "eval-questions.json")
const EXTRA = path.join(ROOT, "data", "eval-extra.json")
const TOP_K = 4 // same as the chat

type Case = { question: string; expected: string; origin: "generated" | "yours" }

function loadEnv() {
  const file = path.join(ROOT, ".env")
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m || process.env[m[1]] !== undefined) continue
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "")
  }
}

// Small CSV reader that understands quoted fields, commas and line breaks inside quotes.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ""
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ",") { row.push(field); field = "" }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(field); field = ""
      if (row.some((f) => f.trim() !== "")) rows.push(row)
      row = []
    } else field += ch
  }
  row.push(field)
  if (row.some((f) => f.trim() !== "")) rows.push(row)
  return rows
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Neon's free database goes to sleep when idle, and the first connection can time out while it wakes up.
async function retryDb<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const msg = (err as Error).message ?? ""
      if (attempt >= 4 || !/reach database server|timed out|ECONNRESET|connection/i.test(msg)) throw err
      process.stdout.write(`\n  database not ready, retrying in 6 seconds (${attempt + 1}/4)...\n`)
      await sleep(6000)
    }
  }
}

async function main() {
  loadEnv()
  const rewrite = process.argv.includes("--rewrite")

  const rows = parseCsv(fs.readFileSync(CSV, "utf8"))
  const header = rows[0].map((h) => h.trim().toLowerCase())
  const si = header.indexOf("source")
  const ci = header.indexOf("content")
  if (si < 0 || ci < 0) throw new Error(`building-codes.csv needs "source" and "content" columns. Found: ${header.join(", ")}`)
  const codes = rows.slice(1).map((r) => ({ source: r[si].trim(), content: r[ci].trim() })).filter((c) => c.source && c.content)
  console.log(`Read ${codes.length} rows from building-codes.csv`)

  // 1. questions written from each row (kept in a file so you can read and edit them)
  let generated: Case[] = []
  if (!rewrite && fs.existsSync(GENERATED)) generated = JSON.parse(fs.readFileSync(GENERATED, "utf8"))
  // forget questions for rows that are no longer in the CSV (for example rows you deleted)
  const current = new Set(codes.map((c) => c.source))
  const before = generated.length
  generated = generated.filter((g) => current.has(g.expected))
  if (generated.length < before) console.log(`Dropped ${before - generated.length} saved question(s) for rows that no longer exist`)
  const have = new Set(generated.map((g) => g.expected))
  const todo = codes.filter((c) => !have.has(c.source))
  if (todo.length) {
    // ONE request for every missing row. The free Gemini plan only allows a few requests a day,
    // and the live site uses the same allowance.
    console.log(`Writing ${todo.length} questions with a single Gemini request...`)
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! })
    try {
      const res = await withRetry(() =>
        ai.models.generateContent({
          model: getModel(),
          contents:
            `Below are passages from the Indian National Building Code, as a JSON list.\n` +
            `For EACH passage write ONE short question that a homeowner, student or site engineer might type into a chat assistant, ` +
            `which that passage answers. Use everyday wording, do not copy phrases from the passage, and do not mention any clause number.\n` +
            `Reply with a JSON list of objects {"id": <the passage id>, "question": "<the question>"} and nothing else.\n\n` +
            JSON.stringify(todo.map((c, i) => ({ id: i, passage: c.content.slice(0, 700) }))),
          config: { responseMimeType: "application/json" },
        })
      )
      const out = JSON.parse(res.text ?? "[]") as { id: number; question: string }[]
      for (const o of out) {
        const row = todo[o.id]
        const q = typeof o.question === "string" ? o.question.trim() : ""
        if (row && q) generated.push({ question: q, expected: row.source, origin: "generated" })
      }
      fs.writeFileSync(GENERATED, JSON.stringify(generated, null, 2))
      console.log(`Saved ${generated.length} questions to data/eval-questions.json`)
      if (generated.length < codes.length) console.log(`  ${codes.length - generated.length} rows still have no question. Run the script again to fill them in.`)
    } catch (err) {
      const msg = (err as Error).message ?? String(err)
      if (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
        console.log("\nGemini's daily free allowance is used up, so no new questions were written. Continuing with the saved ones.")
      } else {
        console.log(`\nCould not write questions (${msg.slice(0, 160)}). Continuing with the saved ones.`)
      }
    }
  }

  // 2. your own questions
  const extra: Case[] = fs.existsSync(EXTRA)
    ? (JSON.parse(fs.readFileSync(EXTRA, "utf8")) as { question: string; expected: string }[]).map((e) => ({ ...e, origin: "yours" as const }))
    : []
  const cases = [...generated, ...extra]

  // 3. run retrieval for every question (the real search the chat uses; no answers are generated)
  const { retrieveRelevantCodes } = await import("../src/lib/rag")
  let hit1 = 0, hitK = 0, mrr = 0
  const misses: { q: string; expected: string; got: string[]; origin: string }[] = []
  const byOrigin: Record<string, { n: number; hitK: number }> = {}

  for (const [i, c] of cases.entries()) {
    const got = await retryDb(() => withRetry(() => retrieveRelevantCodes(c.question, TOP_K)))
    const sources = got.map((g) => g.source)
    const rank = sources.findIndex((s) => s === c.expected || s.includes(c.expected))
    const o = (byOrigin[c.origin] ??= { n: 0, hitK: 0 })
    o.n++
    if (rank === 0) hit1++
    if (rank >= 0) { hitK++; o.hitK++; mrr += 1 / (rank + 1) }
    else misses.push({ q: c.question, expected: c.expected, got: sources, origin: c.origin })
    process.stdout.write(`\r  searching ${i + 1}/${cases.length}`)
    await sleep(600)
  }

  const n = cases.length
  const pct = (x: number, d = n) => (d ? ((x / d) * 100).toFixed(1) : "n/a") + "%"
  console.log(`\n\n=== Retrieval results (${n} questions, top ${TOP_K}) ===`)
  console.log(`Right row ranked first:      ${hit1}/${n}  ${pct(hit1)}`)
  console.log(`Right row in the top ${TOP_K}:      ${hitK}/${n}  ${pct(hitK)}`)
  console.log(`Mean reciprocal rank:        ${(mrr / (n || 1)).toFixed(3)}`)
  for (const [k, v] of Object.entries(byOrigin)) console.log(`  ${k.padEnd(10)} in top ${TOP_K}: ${v.hitK}/${v.n}  ${pct(v.hitK, v.n)}`)

  if (misses.length) {
    console.log(`\n--- ${misses.length} misses ---`)
    for (const m of misses) {
      console.log(`\nQ: ${m.q}\n  wanted: ${m.expected}\n  got:    ${m.got.join("\n          ")}`)
    }
  }
  fs.writeFileSync(path.join(ROOT, "data", "eval-report.json"), JSON.stringify({ n, hit1, hitK, mrr: mrr / (n || 1), misses }, null, 2))
  console.log("\nFull report: data/eval-report.json")
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })