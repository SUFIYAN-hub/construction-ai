import { describe, it, expect } from "vitest"
import { withRetry, statusOf, friendlyAiError, getModel, pacificDay } from "./gemini"

describe("statusOf", () => {
  it("reads status, code or the message", () => {
    expect(statusOf({ status: 429 })).toBe(429)
    expect(statusOf({ code: 503 })).toBe(503)
    expect(statusOf(new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'))).toBe(429)
    expect(statusOf(new Error("boom"))).toBeUndefined()
    expect(statusOf(null)).toBeUndefined()
  })
})

describe("withRetry", () => {
  it("retries temporary errors and then succeeds", async () => {
    let calls = 0
    const out = await withRetry(async () => { if (++calls < 3) throw { status: 503 }; return "ok" }, 2, 1)
    expect(out).toBe("ok")
    expect(calls).toBe(3)
  })
  it("gives up after the retry limit", async () => {
    let calls = 0
    await expect(withRetry(async () => { calls++; throw { status: 429 } }, 2, 1)).rejects.toEqual({ status: 429 })
    expect(calls).toBe(3)
  })
  it("does not retry errors that will not change", async () => {
    let calls = 0
    await expect(withRetry(async () => { calls++; throw { status: 400 } }, 2, 1)).rejects.toEqual({ status: 400 })
    expect(calls).toBe(1)
  })
})

describe("friendlyAiError", () => {
  it("maps a rate limit to a clear message", () => {
    expect(friendlyAiError({ status: 429 }).status).toBe(429)
    expect(friendlyAiError(new Error("secret internal detail")).message).not.toContain("secret")
  })
})

describe("getModel", () => {
  it("uses GEMINI_MODEL when set, otherwise the default", () => {
    const old = process.env.GEMINI_MODEL
    process.env.GEMINI_MODEL = "  some-other-model "
    expect(getModel()).toBe("some-other-model")
    delete process.env.GEMINI_MODEL
    expect(getModel()).toBe("gemini-3.6-flash")
    if (old !== undefined) process.env.GEMINI_MODEL = old
  })
})

describe("pacificDay", () => {
  it("follows Pacific time, not UTC or India time", () => {
    expect(pacificDay(new Date("2026-12-19T07:00:00Z"))).toBe("2026-12-18") // 11 pm on the 18th in California
    expect(pacificDay(new Date("2026-12-19T09:00:00Z"))).toBe("2026-12-19") // 1 am on the 19th
    expect(pacificDay(new Date("2026-07-01T06:59:00Z"))).toBe("2026-06-30") // summer time (UTC-7)
    expect(pacificDay(new Date("2026-07-01T07:00:00Z"))).toBe("2026-07-01")
  })
})