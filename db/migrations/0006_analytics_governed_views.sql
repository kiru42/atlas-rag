-- 0006 — Structured data for the governed SQL tool (local stand-in for Snowflake).
--
-- Analytical questions ("What were our European sales last quarter?") are not
-- answered from embedded text. They are answered by executing an APPROVED,
-- PARAMETERIZED query against GOVERNED VIEWS (src/lib/tools/sql/catalog.ts).
-- In Azure mode the same catalog can target Snowflake (connectors/snowflake).
--
-- Base tables are not granted to any runtime role. The views run with the
-- owner's privileges (security_invoker = false, the default) and filter on the
-- tenant themselves, so the web role can read *only* these shapes.

CREATE SCHEMA analytics;

CREATE TABLE analytics.financials (
  organization_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  fiscal_quarter        text NOT NULL CHECK (fiscal_quarter ~ '^[0-9]{4}-Q[1-4]$'),
  region                text NOT NULL CHECK (region IN ('EU', 'NA', 'APAC')),
  country               text NOT NULL,
  business_unit         text NOT NULL,
  revenue_eur           numeric(14, 2) NOT NULL,
  operating_income_eur  numeric(14, 2) NOT NULL,
  source_system         text NOT NULL DEFAULT 'erp-fixture',
  refreshed_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, fiscal_quarter, country, business_unit)
);

CREATE VIEW analytics.v_sales_by_region_quarter AS
  SELECT fiscal_quarter, region,
         sum(revenue_eur)::numeric(14, 2) AS revenue_eur,
         count(DISTINCT country)::int     AS countries,
         max(refreshed_at)                AS refreshed_at
  FROM analytics.financials
  WHERE organization_id = app_current_org()
  GROUP BY fiscal_quarter, region;

CREATE VIEW analytics.v_sales_by_country_quarter AS
  SELECT fiscal_quarter, region, country,
         sum(revenue_eur)::numeric(14, 2) AS revenue_eur,
         max(refreshed_at)                AS refreshed_at
  FROM analytics.financials
  WHERE organization_id = app_current_org()
  GROUP BY fiscal_quarter, region, country;

CREATE VIEW analytics.v_operating_margin_by_bu AS
  SELECT fiscal_quarter, business_unit,
         sum(revenue_eur)::numeric(14, 2)          AS revenue_eur,
         sum(operating_income_eur)::numeric(14, 2) AS operating_income_eur,
         max(refreshed_at)                         AS refreshed_at
  FROM analytics.financials
  WHERE organization_id = app_current_org()
  GROUP BY fiscal_quarter, business_unit;

GRANT USAGE ON SCHEMA analytics TO atlas_app_role;
GRANT SELECT ON analytics.v_sales_by_region_quarter, analytics.v_sales_by_country_quarter,
                analytics.v_operating_margin_by_bu TO atlas_app_role;
-- The worker loads the fixture data during seeding.
GRANT USAGE ON SCHEMA analytics TO atlas_worker_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON analytics.financials TO atlas_worker_role;
ALTER TABLE analytics.financials ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON analytics.financials TO atlas_worker_role
  USING (organization_id = app_current_org()) WITH CHECK (organization_id = app_current_org());
