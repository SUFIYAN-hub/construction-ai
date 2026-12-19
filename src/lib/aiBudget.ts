import { prisma } from "@/lib/db"
import { pacificDay } from "@/lib/gemini"

// GEMINI_DAILY_LIMIT in .env is how many AI answers the site may start per day (0 or unset = no limit).
// Set it a little below Google's real limit, because retries also use up requests.
function dailyLimit(): number {
  const n = Number(process.env.GEMINI_DAILY_LIMIT)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Reserves one AI request for today. Returns false when today's allowance is used up. */
export async function reserveAiCall(): Promise<boolean> {
  const max = dailyLimit()
  if (!max) return true
  const day = pacificDay()
  try {
    await prisma.aiUsageDay.upsert({ where: { day }, create: { day }, update: {} })
  } catch {
    // two requests created today's row at the same moment; the row exists now, so carry on
  }
  // Counts the request only while under the limit, so parallel requests cannot go over it
  const r = await prisma.aiUsageDay.updateMany({ where: { day, count: { lt: max } }, data: { count: { increment: 1 } } })
  return r.count === 1
}

/** Gives back a reservation when the request failed before it reached Gemini. */
export async function releaseAiCall(): Promise<void> {
  if (!dailyLimit()) return
  try {
    await prisma.aiUsageDay.updateMany({ where: { day: pacificDay(), count: { gt: 0 } }, data: { count: { decrement: 1 } } })
  } catch (err) {
    console.error("releaseAiCall failed:", err)
  }
}