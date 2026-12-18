/**
 * Governed SQL tool — catalog of APPROVED, PARAMETERIZED queries.
 *
 * The model (or router) never writes SQL. It may only pick a query id and
 * provide parameters, which are validated with Zod and bound as parameters.
 * Each query reads a governed view (tenant-filtered, column-limited). Derived
 * figures (growth, margins) are computed here, deterministically, and handed
 * to the answer generator as evidence — the LLM does not do arithmetic.
 */
import { z } from "zod";

const quarter = z.string().regex(/^\d{4}-Q[1-4]$/);
const region = z.enum(["EU", "NA", "APAC"]);

export function previousQuarter(q: string): string {
  const [y, n] = q.split("-Q").map(Number) as [number, number];
  return n === 1 ? `${y - 1}-Q4` : `${y}-Q${n - 1}`;
}

export interface CatalogQuery<P extends z.ZodType> {
  id: string;
  description: string;
  params: P;
  /** Groups allowed to run it (admins always can). */
  allowedGroups: string[];
  postgres: (p: z.infer<P>) => { text: string; values: unknown[] };
  snowflake: (p: z.infer<P>) => { statement: string; bindings: Record<string, { type: "TEXT"; value: string }> };
}

const text = (v: string) => ({ type: "TEXT" as const, value: v });

export const SQL_CATALOG = {
  sales_by_region_quarter: {
    id: "sales_by_region_quarter",
    description: "Revenue of one region for a fiscal quarter, with the previous quarter for comparison.",
    params: z.object({ region, quarter }),
    allowedGroups: ["finance", "leadership", "sales"],
    postgres: (p) => ({
      text: `SELECT fiscal_quarter, region, revenue_eur::text AS revenue_eur, countries, refreshed_at
             FROM analytics.v_sales_by_region_quarter
             WHERE region = $1 AND fiscal_quarter IN ($2, $3) ORDER BY fiscal_quarter`,
      values: [p.region, p.quarter, previousQuarter(p.quarter)],
    }),
    snowflake: (p) => ({
      statement: `SELECT FISCAL_QUARTER, REGION, REVENUE_EUR, COUNTRIES, REFRESHED_AT
                  FROM GOVERNED.V_SALES_BY_REGION_QUARTER WHERE REGION = ? AND FISCAL_QUARTER IN (?, ?) ORDER BY FISCAL_QUARTER`,
      bindings: { "1": text(p.region), "2": text(p.quarter), "3": text(previousQuarter(p.quarter)) },
    }),
  } satisfies CatalogQuery<z.ZodObject<{ region: typeof region; quarter: typeof quarter }>>,

  sales_by_country_quarter: {
    id: "sales_by_country_quarter",
    description: "Revenue per country of one region for a fiscal quarter.",
    params: z.object({ region, quarter }),
    allowedGroups: ["finance", "leadership", "sales"],
    postgres: (p) => ({
      text: `SELECT fiscal_quarter, region, country, revenue_eur::text AS revenue_eur, refreshed_at
             FROM analytics.v_sales_by_country_quarter WHERE region = $1 AND fiscal_quarter = $2 ORDER BY revenue_eur DESC`,
      values: [p.region, p.quarter],
    }),
    snowflake: (p) => ({
      statement: `SELECT FISCAL_QUARTER, REGION, COUNTRY, REVENUE_EUR, REFRESHED_AT FROM GOVERNED.V_SALES_BY_COUNTRY_QUARTER
                  WHERE REGION = ? AND FISCAL_QUARTER = ? ORDER BY REVENUE_EUR DESC`,
      bindings: { "1": text(p.region), "2": text(p.quarter) },
    }),
  } satisfies CatalogQuery<z.ZodObject<{ region: typeof region; quarter: typeof quarter }>>,

  operating_margin_by_bu: {
    id: "operating_margin_by_bu",
    description: "Revenue, operating income and operating margin per business unit for a fiscal quarter.",
    params: z.object({ quarter }),
    allowedGroups: ["finance", "leadership"],
    postgres: (p) => ({
      text: `SELECT fiscal_quarter, business_unit, revenue_eur::text AS revenue_eur, operating_income_eur::text AS operating_income_eur, refreshed_at
             FROM analytics.v_operating_margin_by_bu WHERE fiscal_quarter = $1 ORDER BY business_unit`,
      values: [p.quarter],
    }),
    snowflake: (p) => ({
      statement: `SELECT FISCAL_QUARTER, BUSINESS_UNIT, REVENUE_EUR, OPERATING_INCOME_EUR, REFRESHED_AT
                  FROM GOVERNED.V_OPERATING_MARGIN_BY_BU WHERE FISCAL_QUARTER = ? ORDER BY BUSINESS_UNIT`,
      bindings: { "1": text(p.quarter) },
    }),
  } satisfies CatalogQuery<z.ZodObject<{ quarter: typeof quarter }>>,
} as const;

export type SqlQueryId = keyof typeof SQL_CATALOG;
