import { GoogleGenAI } from "@google/genai"
import { auth } from "../../../../auth"
import { NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { checkAndIncrementUsage, refundUsage } from "@/lib/usage"
import { retrieveRelevantCodes } from "@/lib/rag"
import { getSystemPrompt } from "@/lib/personas"
import { withRetry, friendlyAiError, getModel } from "@/lib/gemini"
import { reserveAiCall, releaseAiCall } from "@/lib/aiBudget"
import { citedSources, unverifiedClauses, displaySource } from "@/lib/citations"

export const maxDuration = 60

const BASE_INSTRUCTION =
  "You are a construction and civil engineering assistant. Answer using the provided reference context when it's relevant to the question — cite the exact clause number from the context (for example Cl.12.2.2) rather than inventing figures. If the reference context doesn't cover the question, answer from general engineering knowledge but clearly say the answer is general guidance, not a specific NBC citation, and recommend the user verify with local municipal byelaws or a licensed engineer. Never state a specific number as an NBC requirement unless it's explicitly present in the provided context."

const HISTORY_MESSAGES = 6
const SOURCES_FOOTER = /\n\n(\*\*Sources\*\*|\*General guidance|\*Note: this answer)[\s\S]*$/

// Earlier messages as Gemini turns: footers removed, same-role neighbours merged, must start with a user turn.
function toTurns(rows: { role: string; content: string }[]) {
  const turns: { role: "user" | "model"; text: string }[] = []
  for (const m of rows) {
    const role = m.role === "assistant" ? "model" : "user"
    const text = m.content.replace(SOURCES_FOOTER, "").slice(0, 1500)
    const last = turns[turns.length - 1]
    if (last && last.role === role) last.text += `\n\n${text}`
    else turns.push({ role, text })
  }
  while (turns.length && turns[0].role !== "user") turns.shift()
  return turns
}

export async function POST(req: Request) {
  let userId: string | null = null
  let charged = false
  let newProjectId: string | null = null

  // Undo what a failed request set up: give back the free request and drop an empty new chat.
  const cleanup = async () => {
    if (charged && userId) await refundUsage(userId)
    if (newProjectId && userId) {
      await prisma.project.deleteMany({ where: { id: newProjectId, userId } }).catch(() => {})
    }
  }

  try {
    const session = await auth()
    if (!session?.user?.email) {
      return NextResponse.json({ error: "Not signed in" }, { status: 401 })
    }

    const body = await req.json().catch(() => null)
    const message = body?.message
    const projectId = body?.projectId
    if (typeof message !== "string" || !message.trim() || message.length > 4000) {
      return NextResponse.json({ error: "Please enter a question (up to 4000 characters)." }, { status: 400 })
    }

    const user = await prisma.user.findUnique({ where: { email: session.user.email } })
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 })
    userId = user.id

    const usage = await checkAndIncrementUsage(user.id, 2000)
    if (!usage.allowed) {
      return usage.reason === "rate"
        ? NextResponse.json({ error: "You're sending messages too quickly. Wait a moment and try again." }, { status: 429 })
        : NextResponse.json({ error: "You've reached your free monthly limit. Upgrade to Pro for unlimited access.", limitReached: true }, { status: 403 })
    }
    charged = usage.charged

    // Stop early, with a clear message, when today's AI allowance is already used up
    if (!(await reserveAiCall())) {
      await cleanup()
      return NextResponse.json(
        { error: "Today's free AI capacity has been used up. Please try again tomorrow.", capacity: true },
        { status: 503 }
      )
    }

    let project
    if (projectId) {
      project = await prisma.project.findFirst({ where: { id: projectId, userId: user.id } })
      if (!project) {
        await releaseAiCall() // nothing was sent to Gemini, so today's allowance is not used
        await cleanup()
        return NextResponse.json({ error: "Project not found" }, { status: 404 })
      }
    } else {
      project = await prisma.project.create({ data: { userId: user.id, title: message.slice(0, 50) } })
      newProjectId = project.id
    }

    // Earlier messages give follow-up questions ("what about 2 floors?") something to refer to
    const recent = await prisma.message.findMany({
      where: { projectId: project.id },
      orderBy: { createdAt: "desc" },
      take: HISTORY_MESSAGES,
    })
    const history = toTurns(recent.reverse())

    // A short follow-up is searched together with the previous question
    const lastQuestion = [...history].reverse().find((t) => t.role === "user")?.text
    const searchText = message.length < 80 && lastQuestion ? `${lastQuestion.slice(0, 300)} ${message}` : message

    // Building-code answers must come from the code database. If the search fails or finds nothing,
    // say so, instead of letting the model answer from memory and quote clause numbers it may have invented.
    let codeContext: { source: string; content: string }[] = []
    try {
      codeContext = await withRetry(() => retrieveRelevantCodes(searchText))
    } catch (err) {
      console.error("Retrieval failed:", err)
    }
    if (codeContext.length === 0) {
      await releaseAiCall()
      await cleanup()
      return NextResponse.json(
        { error: "Could not search the building-code database right now. Please try again in a moment." },
        { status: 503 }
      )
    }
    const contextText = codeContext.map((c) => `[${c.source}]: ${c.content}`).join("\n")

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! })
    const geminiStream = await withRetry(() =>
      ai.models.generateContentStream({
        model: getModel(),
        contents: [
          ...history.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
          {
            role: "user",
            parts: [{
              text: `Reference NBC 2016 context (use this as your primary source when relevant; cite the clause number if context is used):\n${contextText}\n\nUser question: ${message}`,
            }],
          },
        ],
        config: { systemInstruction: getSystemPrompt(user.persona as any, BASE_INSTRUCTION) },
      })
    )

    const encoder = new TextEncoder()
    const pid = project.id
    const uid = user.id
    const askedAt = new Date()

    const stream = new ReadableStream({
      async start(controller) {
        let reply = ""
        try {
          for await (const chunk of geminiStream) {
            const t = chunk.text ?? ""
            if (t) {
              reply += t
              controller.enqueue(encoder.encode(t))
            }
          }
          if (!reply.trim()) throw new Error("Empty answer from the model")

          const sources = citedSources(reply, codeContext)
          const unverified = unverifiedClauses(reply, codeContext)
          let footer = sources.length
            ? `\n\n**Sources**\n${sources.map((s) => `- ${displaySource(s)}`).join("\n")}`
            : `\n\n*General guidance, not a specific NBC citation. Verify with your local municipal byelaws.*`
          if (unverified.length) {
            footer += `\n\n*Note: this answer mentions clause ${unverified.join(", ")}, which is not in our NBC database. Check it against the code itself before relying on it.*`
          }
          controller.enqueue(encoder.encode(footer))

          // Question and answer are saved together, with explicit times so their order is always right
          await prisma.message.createMany({
            data: [
              { projectId: pid, userId: uid, role: "user", content: message, createdAt: askedAt },
              { projectId: pid, userId: uid, role: "assistant", content: reply + footer, createdAt: new Date(askedAt.getTime() + 1) },
            ],
          })
        } catch (err) {
          console.error("Chat stream error:", err)
          if (!reply.trim()) await cleanup()
          controller.enqueue(encoder.encode("\n\nSomething went wrong while answering. Please try again."))
        } finally {
          controller.close()
        }
      },
    })

    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Project-Id": project.id,
      },
    })
  } catch (err) {
    console.error("Chat API error:", err)
    await cleanup()
    const { message, status } = friendlyAiError(err)
    return NextResponse.json({ error: message }, { status })
  }
}