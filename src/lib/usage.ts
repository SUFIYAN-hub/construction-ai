import { prisma } from "@/lib/db"

const FREE_MONTHLY_LIMIT = 15

export type UsageResult =
  | { allowed: true; remaining: number; charged: boolean }
  | { allowed: false; reason: "limit" | "rate"; remaining: 0; charged: false }

/**
 * Atomically checks the monthly limit and a minimum gap between requests, then counts the request.
 * `charged` is true only when a free-tier request was counted, so a failed request can be refunded.
 */
export async function checkAndIncrementUsage(userId: string, minGapMs = 2000): Promise<UsageResult> {
  const now = new Date()
  let sub = await prisma.subscription.upsert({ where: { userId }, create: { userId }, update: {} })

  // One conditional write decides whether this request is too soon after the last one.
  const slot = await prisma.subscription.updateMany({
    where: {
      userId,
      OR: [{ lastRequestAt: null }, { lastRequestAt: { lt: new Date(now.getTime() - minGapMs) } }],
    },
    data: { lastRequestAt: now },
  })
  if (slot.count === 0) return { allowed: false, reason: "rate", remaining: 0, charged: false }

  // Reset the monthly counter when a new calendar month has started
  const monthsSinceReset =
    (now.getFullYear() - sub.usageResetAt.getFullYear()) * 12 + (now.getMonth() - sub.usageResetAt.getMonth())
  if (monthsSinceReset >= 1) {
    sub = await prisma.subscription.update({ where: { userId }, data: { monthlyUsageCount: 0, usageResetAt: now } })
  }

  if (sub.planTier === "pro" && sub.status === "active") {
    return { allowed: true, remaining: -1, charged: false }
  }

  // Count the request only if the user is still under the limit; two parallel requests cannot both pass.
  const counted = await prisma.subscription.updateMany({
    where: { userId, monthlyUsageCount: { lt: FREE_MONTHLY_LIMIT } },
    data: { monthlyUsageCount: { increment: 1 } },
  })
  if (counted.count === 0) return { allowed: false, reason: "limit", remaining: 0, charged: false }

  return { allowed: true, remaining: Math.max(0, FREE_MONTHLY_LIMIT - sub.monthlyUsageCount - 1), charged: true }
}

// Give back a free-tier request that did not produce an answer.
export async function refundUsage(userId: string): Promise<void> {
  try {
    await prisma.subscription.updateMany({
      where: { userId, monthlyUsageCount: { gt: 0 } },
      data: { monthlyUsageCount: { decrement: 1 } },
    })
  } catch (err) {
    console.error("refundUsage failed:", err)
  }
}