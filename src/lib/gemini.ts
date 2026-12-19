const RETRYABLE = new Set([429, 500, 502, 503, 504])

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null
  if (typeof e?.status === "number") return e.status
  if (typeof e?.code === "number") return e.code
  const m = String(e?.message ?? "").match(/\b(429|500|502|503|504)\b/)
  return m ? Number(m[1]) : undefined
}

// Retries temporary Gemini failures (rate limit, overloaded) with a short, growing pause.
export async function withRetry<T>(fn: () => Promise<T>, retries = 2, baseMs = 700): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const status = statusOf(err)
      if (attempt >= retries || status === undefined || !RETRYABLE.has(status)) throw err
      await sleep(baseMs * 2 ** attempt + Math.random() * 300)
    }
  }
}

// A message that is safe to show to a user, and the HTTP status to send with it.
export function friendlyAiError(err: unknown): { message: string; status: number } {
  if (statusOf(err) === 429) {
    return { message: "The AI is busy right now. Please try again in a minute.", status: 429 }
  }
  return { message: "The AI could not answer right now. Please try again.", status: 502 }
}

// The model name lives in .env (GEMINI_MODEL), so it can be changed without editing code.
export function getModel(): string {
  return process.env.GEMINI_MODEL?.trim() || "gemini-3.6-flash"
}

// Google's daily request quota resets at midnight Pacific time, so the budget is counted per Pacific day.
export function pacificDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now) // YYYY-MM-DD
}