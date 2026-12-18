import { getConfig } from "@/lib/config";
import { withSpan } from "@/lib/telemetry/tracing";
import { routeWithModel } from "./model-router";
import { routeDeterministic } from "./rules";
import type { RouteDecision } from "./types";

export type { Route, RouteDecision } from "./types";

/** Rules first; the model router only for low-confidence questions, if enabled. */
export async function decideRoutes(question: string, now = new Date()): Promise<RouteDecision> {
  return withSpan("atlas.route", {}, async (span) => {
    const config = getConfig();
    let decision = routeDeterministic(question, { now });
    if (decision.confidence === "low" && config.AI_MODE === "azure" && config.ROUTER_MODE === "hybrid") {
      decision = await routeWithModel(question, decision, now);
    }
    span.setAttributes({
      "atlas.route.kinds": decision.routes.map((r) => r.kind).join(","),
      "atlas.route.method": decision.method,
    });
    return decision;
  });
}
