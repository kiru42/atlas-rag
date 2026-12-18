/**
 * Optional model-based router (AI_MODE=azure, ROUTER_MODE=hybrid).
 *
 * Only called when the deterministic rules found no signal. The model must
 * return a JSON object validated by the same Zod schema as the rules; any
 * error, timeout or invalid output falls back to document retrieval. The
 * model output is a *suggestion*: tools still authorize every call.
 */
import { generateObject } from "ai";
import { z } from "zod";
import { createAzureClient } from "@/lib/ai/azure/provider";
import { getConfig } from "@/lib/config";
import { withSpan } from "@/lib/telemetry/tracing";
import { routeSchema, type RouteDecision } from "./types";

const ROUTER_INSTRUCTIONS = `You route questions for an enterprise knowledge assistant.
Choose one or more data-access strategies:
- rag: policies, procedures, documentation, decisions, anything written in documents.
- sql: aggregated business figures (sales, revenue, operating margins) by quarter/region/business unit.
- live_api fx_rates: current or historical currency exchange rates.
- mcp jira_search_issues: live status of Jira issues.
- write_action: the user asks to create or modify something (never executed automatically).
Use quarters formatted YYYY-Qn. Default to rag when unsure.`;

const outputSchema = z.object({ routes: z.array(routeSchema).min(1).max(3), reason: z.string().max(300) });

export async function routeWithModel(question: string, fallback: RouteDecision, now: Date): Promise<RouteDecision> {
  const config = getConfig();
  const deployment = config.AZURE_OPENAI_ROUTER_DEPLOYMENT ?? config.AZURE_OPENAI_CHAT_DEPLOYMENT!;
  try {
    return await withSpan("atlas.route.model", { "atlas.router.deployment": deployment }, async () => {
      const { object } = await generateObject({
        model: createAzureClient(config)(
          deployment,
          !config.AZURE_OPENAI_ROUTER_DEPLOYMENT && config.AZURE_OPENAI_CHAT_MODEL
            ? { modelId: config.AZURE_OPENAI_CHAT_MODEL }
            : undefined,
        ),
        schema: outputSchema,
        instructions: ROUTER_INSTRUCTIONS,
        prompt: `Today is ${now.toISOString().slice(0, 10)}.\nQuestion: ${question}`,
        temperature: 0,
        maxOutputTokens: 1_000, // headroom for reasoning tokens
        abortSignal: AbortSignal.timeout(4_000),
      });
      return {
        routes: object.routes,
        method: "model" as const,
        confidence: "high" as const,
        reasons: [`model router: ${object.reason}`],
        language: fallback.language,
      };
    });
  } catch {
    return {
      ...fallback,
      method: "fallback",
      reasons: [...fallback.reasons, "model router failed or timed out: kept document retrieval"],
    };
  }
}
