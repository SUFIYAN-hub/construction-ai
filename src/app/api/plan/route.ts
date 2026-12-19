import { GoogleGenAI } from "@google/genai"
import { auth } from "../../../../auth"
import { NextResponse } from "next/server"
import { z } from "zod"
import { prisma } from "@/lib/db"
import { generateFloorPlan } from "@/lib/floorplan"
import { checkAndIncrementUsage, refundUsage } from "@/lib/usage"
import { retrieveRelevantCodes } from "@/lib/rag"
import { withRetry, getModel } from "@/lib/gemini"
import { reserveAiCall } from "@/lib/aiBudget"

export const maxDuration = 60

const PlanSchema = z.object({
  plotLength: z.number().min(3).max(200),
  plotWidth: z.number().min(3).max(200),
  bedrooms: z.number().int().min(0).max(8),
  bathrooms: z.number().int().min(0).max(8),
  hasKitchen: z.boolean(),
  roadWidth: z.number().min(1).max(60),
  houseType: z.enum(["detached", "semi-detached", "row"]),
  budgetRange: z.string().max(60).optional(),
})

const ROADMAP_CAPACITY =
  "Today's free AI capacity has been used up, so the written roadmap is not included. Your floor plan, compliance checklist, 3D model and cost estimate are ready above. Generate the plan again tomorrow for a full construction roadmap."

const ROADMAP_FALLBACK =
  "The written roadmap could not be generated right now. Your floor plan, compliance checklist, 3D model and cost estimate are ready above. Generate the plan again later for a full construction roadmap."

export async function POST(req: Request) {
  let userId: string | null = null
  let charged = false

  try {
    const session = await auth()
    if (!session?.user?.email) {
      return NextResponse.json({ error: "Not signed in" }, { status: 401 })
    }

    const parsed = PlanSchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: "Please check the plot size, road width and room counts." }, { status: 400 })
    }
    const { plotLength, plotWidth, bedrooms, bathrooms, hasKitchen, roadWidth, houseType, budgetRange } = parsed.data

    const user = await prisma.user.findUnique({ where: { email: session.user.email } })
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 })
    userId = user.id

    const usage = await checkAndIncrementUsage(user.id, 8000)
    if (!usage.allowed) {
      return usage.reason === "rate"
        ? NextResponse.json({ error: "Please wait a few seconds before generating another plan." }, { status: 429 })
        : NextResponse.json({ error: "You've reached your free monthly limit. Upgrade to Pro for unlimited access.", limitReached: true }, { status: 403 })
    }
    charged = usage.charged

    const plan = generateFloorPlan({ plotLength, plotWidth, bedrooms, bathrooms, hasKitchen, roadWidth, houseType })

    // The layout and checks above never depend on the AI. If the AI is down, the user still gets them.
    let roadmapText = ""
    const aiAvailable = await reserveAiCall()
    try {
      if (!aiAvailable) throw new Error("capacity")
      let codeContext: { source: string; content: string }[] = []
      try {
        codeContext = await withRetry(() =>
          retrieveRelevantCodes(`${houseType} house, ${bedrooms} bedrooms, ${bathrooms} bathrooms, plot ${plotWidth}x${plotLength}m, setbacks open space`)
        )
      } catch (err) {
        console.error("Plan retrieval failed:", err)
      }
      const contextText = codeContext.map((c) => `[${c.source}]: ${c.content}`).join("\n")

      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! })
      const prompt =
        `Reference building code context:\n${contextText}\n\n` +
        `Plot: ${plotWidth} m frontage x ${plotLength} m deep. Bedrooms: ${bedrooms}. Bathrooms: ${bathrooms}. ` +
        `Kitchen: ${hasKitchen ? "yes" : "no"}. Budget range: ${budgetRange || "not specified"}.\n\n` +
        `Layout facts already computed (use these exactly, do not contradict them): ${plan.notes}\n\n` +
        `Give a full construction roadmap for this house, citing the reference context where relevant. ` +
        `If the layout notes list failing checks, start with a short section on what to change.`

      const result = await withRetry(() =>
        ai.models.generateContent({
          model: getModel(),
          contents: prompt,
          config: {
            systemInstruction:
              "You are a construction planning assistant. Give practical, step-by-step house-building roadmaps in markdown. Cover: approvals/permits, foundation type suited to plot size, structural approach, rough construction sequence and timeline, and key budget considerations. Keep it concise and actionable. Note where a licensed structural engineer's sign-off is required.",
          },
        })
      )
      roadmapText = result.text ?? ""
    } catch (err) {
      if (aiAvailable) console.error("Roadmap generation failed:", err)
    }

    const roadmapOk = roadmapText.trim().length > 0
    if (!roadmapOk) {
      roadmapText = aiAvailable ? ROADMAP_FALLBACK : ROADMAP_CAPACITY
      if (charged) {
        await refundUsage(user.id) // the user did not get the full result, so the request is not counted
        charged = false
      }
    }

    const project = await prisma.project.create({
      data: {
        userId: user.id,
        title: `House Plan — ${plotLength}x${plotWidth}m`,
        planRequest: {
          create: {
            plotLength, plotWidth, bedrooms, bathrooms, hasKitchen, roadWidth, houseType,
            budgetRange: budgetRange || null,
            floorPlan: {
              create: { svgData: plan.svg, roadmapText, complianceJson: JSON.stringify(plan.checks) },
            },
          },
        },
      },
    })

    return NextResponse.json({ projectId: project.id })
  } catch (err) {
    console.error("Plan API error:", err)
    if (charged && userId) await refundUsage(userId)
    return NextResponse.json({ error: "Could not create the plan. Please try again." }, { status: 500 })
  }
}