/**
 * Live exchange rates — queried at answer time, never indexed.
 *
 * Providers:
 *   frankfurter  https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD
 *                Free, no key, publishes European Central Bank reference
 *                rates (working days, ~16:00 CET). Not a trading feed.
 *   fixture      ⚠ DEMO FIXTURE: fixed, clearly dated rates for offline demos/tests.
 * Rates keep their source date and are cached briefly per pair. Conversions
 * are computed in code, with explicit rounding, never by the LLM.
 */
import type { EvidenceItem } from "@/lib/ai/types";
import { httpJson } from "@/lib/connectors/http";
import { withSpan } from "@/lib/telemetry/tracing";

export interface FxQuote {
  base: string;
  quote: string;
  rate: number;
  date: string;
  source: string;
}

const FIXTURE_RATES: Record<string, number> = { "EUR/USD": 1.0711, "EUR/GBP": 0.83848, "EUR/CHF": 0.9352, "EUR/JPY": 163.42 };
const FIXTURE_DATE = "2026-12-17";

export function fixtureQuote(base: string, quote: string): FxQuote | null {
  const direct = FIXTURE_RATES[`${base}/${quote}`];
  const inverse = FIXTURE_RATES[`${quote}/${base}`];
  if (base === quote) return { base, quote, rate: 1, date: FIXTURE_DATE, source: "DEMO fixture rates" };
  const rate = direct ?? (inverse ? 1 / inverse : undefined);
  return rate === undefined
    ? null
    : { base, quote, rate: Number(rate.toFixed(6)), date: FIXTURE_DATE, source: "DEMO fixture rates (not live)" };
}

const cache = new Map<string, { at: number; quote: FxQuote }>();
const TTL_MS = 10 * 60_000;

export async function frankfurterQuote(base: string, quote: string, f: typeof fetch = fetch): Promise<FxQuote> {
  const key = `${base}/${quote}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.quote;
  const r = await httpJson<{ base: string; date: string; rates: Record<string, number> }>(
    `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(base)}&symbols=${encodeURIComponent(quote)}`,
    { fetch: f, timeoutMs: 5_000, retries: 1 },
  );
  const rate = r.rates[quote];
  if (rate === undefined) throw new Error(`no ${key} rate returned`);
  const result = {
    base: r.base,
    quote,
    rate,
    date: r.date,
    source: "European Central Bank reference rate via api.frankfurter.dev",
  };
  cache.set(key, { at: Date.now(), quote: result });
  return result;
}

export async function runFxTool(
  params: { base: string; quote: string },
  ordinal: number,
  provider = process.env.FX_PROVIDER ?? "fixture",
): Promise<EvidenceItem> {
  return withSpan(
    "atlas.tool.fx",
    { "atlas.tool.pair": `${params.base}/${params.quote}`, "atlas.tool.provider": provider },
    async () => {
      const q =
        provider === "frankfurter" ? await frankfurterQuote(params.base, params.quote) : fixtureQuote(params.base, params.quote);
      if (!q) {
        return {
          ordinal,
          kind: "tool",
          toolName: "fx_rates",
          label: `Exchange rate ${params.base}/${params.quote}`,
          content: `No rate is available for ${params.base}/${params.quote}.`,
        };
      }
      return {
        ordinal,
        kind: "tool",
        toolName: "fx_rates",
        label: `Exchange rate ${q.base}/${q.quote} — ${q.source}`,
        content: `The ${q.base}/${q.quote} exchange rate was ${q.rate} on ${q.date} (1 ${q.base} = ${q.rate} ${q.quote}, source: ${q.source}). Reference rates are published once per working day and are not suitable for trading.`,
        asOf: q.date,
      };
    },
  );
}
