/**
 * Credentialed connectors and tools, tested against fixtures shaped like the
 * documented API responses (tests/fixtures/connectors). No network access.
 * These tests prove request construction, pagination, change/deletion
 * detection and permission mapping — NOT that a live tenant accepts them.
 */
import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfluenceConnector } from "@/lib/connectors/confluence";
import { SharePointConnector } from "@/lib/connectors/sharepoint";
import { ConnectorAuthError, type ConnectorContext } from "@/lib/connectors/types";
import { frankfurterQuote, fixtureQuote } from "@/lib/tools/fx";
import { buildJql, searchIssues } from "@/lib/tools/jira";
import { runSnowflakeStatement, snowflakeJwt } from "@/lib/tools/sql/snowflake";
import { buildTsQueries } from "@/lib/retrieval/sql";
import { redact } from "@/lib/telemetry/logger";

const fixture = (name: string) => JSON.parse(readFileSync(path.resolve(__dirname, "../fixtures/connectors", name), "utf8"));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function ctx(over: Partial<ConnectorContext>): ConnectorContext {
  return {
    organizationId: "11111111-1111-4111-8111-111111111111",
    dataSourceId: "22222222-2222-4222-8222-222222222222",
    scope: {},
    defaultPrincipals: ["group:engineering"],
    connection: { baseUrl: "https://contoso-demo.atlassian.net", authType: "api_token", secretRef: "env:X" },
    cursor: {},
    getSecret: async () => "bot@contoso.example:token",
    fetch: vi.fn(),
    ...over,
  };
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("Confluence connector (fixtures)", () => {
  const f = fixture("confluence.json");

  it("paginates pages with the v2 cursor links and sends Basic auth", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/spaces?keys=ENG")) return json(f.spaces);
      if (url.includes("cursor=abc")) return json(f.pagesPage2);
      if (url.includes("/spaces/98305/pages")) return json(f.pagesPage1);
      throw new Error(`unexpected ${url}`);
    });
    const pages = await collect(
      new ConfluenceConnector().listChanges(ctx({ scope: { spaceKeys: ["ENG"] }, fetch: fetchMock as never })),
    );
    expect(pages[0]!.upserts.map((u) => u.sourceItemId)).toEqual(["1001", "1002"]);
    expect(pages[0]!.upserts[0]!.sourceUrl).toBe(
      "https://contoso-demo.atlassian.net/wiki/spaces/ENG/pages/1001/Incident+response+guide",
    );
    const auth = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(auth.Authorization).toBe(`Basic ${Buffer.from("bot@contoso.example:token").toString("base64")}`);
  });

  it("detects unchanged versions and deleted pages from the cursor", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("keys=") ? json(f.spaces) : url.includes("cursor=") ? json(f.pagesPage2) : json(f.pagesPage1),
    );
    const [page] = await collect(
      new ConfluenceConnector().listChanges(
        ctx({ scope: { spaceKeys: ["ENG"] }, cursor: { pages: { "1001": 7, "0999": 2 } }, fetch: fetchMock as never }),
      ),
    );
    expect(page!.upserts.map((u) => u.sourceItemId)).toEqual(["1002"]); // 1001 unchanged (version 7)
    expect(page!.deletions).toEqual(["0999"]);
  });

  it("maps group restrictions, inherits space defaults, and fails closed on 401", async () => {
    const c = new ConfluenceConnector();
    const item = { sourceItemId: "1001" } as never;
    expect(await c.getPermissions(ctx({ fetch: (async () => json(f.restrictionsGroup)) as never }), item)).toEqual([
      "group:engineering-leads",
    ]);
    expect(await c.getPermissions(ctx({ fetch: (async () => json(f.restrictionsNone)) as never }), item)).toEqual([
      "group:engineering",
    ]);
    await expect(
      c.getPermissions(ctx({ fetch: (async () => json({ message: "unauthorized" }, 401)) as never }), item),
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });
});

describe("SharePoint connector via Graph delta (fixtures)", () => {
  const f = fixture("sharepoint.json");
  const connector = new SharePointConnector(async () => async () => "fake-token");

  it("follows nextLink, keeps the deltaLink as checkpoint, skips folders and unsupported files, reports deletions", async () => {
    const fetchMock = vi.fn(async (url: string) => (url.includes("token=page2") ? json(f.delta2) : json(f.delta1)));
    const pages = await collect(connector.listChanges(ctx({ scope: { driveId: "b!drive" }, fetch: fetchMock as never })));
    expect(pages).toHaveLength(2);
    expect(pages[0]!.upserts.map((u) => u.title)).toEqual(["Travel Policy"]);
    expect(pages[1]!.deletions).toEqual(["01OLD"]);
    expect(pages[1]!.upserts).toEqual([]); // diagram.png unsupported
    expect(pages[1]!.cursor).toEqual({ deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=final" });
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({
      Authorization: "Bearer fake-token",
      Prefer: "deltashowsharingchanges",
    });
  });

  it("resumes from the stored deltaLink", async () => {
    const fetchMock = vi.fn(async () =>
      json({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=next" }),
    );
    await collect(
      connector.listChanges(
        ctx({
          scope: { driveId: "b!drive" },
          cursor: { deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=final" },
          fetch: fetchMock as never,
        }),
      ),
    );
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toContain("token=final");
  });

  it("maps Graph permissions to principals and never maps anonymous links", async () => {
    const principals = await connector.getPermissions(
      ctx({ scope: { driveId: "b!drive" }, fetch: (async () => json(f.permissions)) as never }),
      { sourceItemId: "01ABC" } as never,
    );
    expect(principals.sort()).toEqual(
      [
        "group:5c1e7d1a-0000-4000-8000-00000000hr01",
        "org:11111111-1111-4111-8111-111111111111",
        "user:7f6b2a10-0000-4000-8000-0000000user1",
      ].sort(),
    );
  });
});

describe("Jira search tool", () => {
  it("builds JQL only from validated arguments", () => {
    expect(buildJql("ATL", { release: "2.4", openOnly: true })).toBe(
      'project = ATL AND fixVersion = "2.4" AND statusCategory != Done ORDER BY priority DESC, updated DESC',
    );
    expect(() => buildJql("ATL", { release: '2.4" OR project = HR', openOnly: false })).toThrow();
  });

  it("calls /rest/api/3/search/jql and follows nextPageToken (live mode, mocked)", async () => {
    const page1 = { ...fixture("jira-search.json"), isLast: false, nextPageToken: "tok2" };
    const page2 = { issues: [], isLast: true };
    const fetchMock = vi.fn(async (url: string) => json(url.includes("nextPageToken=tok2") ? page2 : page1));
    const r = await searchIssues(
      {
        mode: "live",
        baseUrl: "https://contoso-demo.atlassian.net",
        email: "bot@contoso.example",
        apiToken: "t",
        projectKey: "ATL",
        fetch: fetchMock as never,
      },
      { release: null, openOnly: true },
    );
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toContain("/rest/api/3/search/jql?jql=");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.issues).toHaveLength(5);
  });
});

describe("Snowflake SQL API client", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const config = {
    account: "myorg-acct",
    user: "atlas_svc",
    privateKeyPem: pem,
    warehouse: "WH_XS",
    role: "ATLAS_READONLY",
    database: "ANALYTICS",
    schema: "GOVERNED",
  };

  it("signs a key-pair JWT with the documented claims", () => {
    const [h, p, s] = snowflakeJwt(config, Date.UTC(2026, 11, 18)).split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(payload.sub).toBe("MYORG-ACCT.ATLAS_SVC");
    expect(payload.iss).toMatch(/^MYORG-ACCT\.ATLAS_SVC\.SHA256:/);
    expect(payload.exp - payload.iat).toBe(3600);
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(privateKey), Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("posts a parameterized statement and maps rows by column name", async () => {
    const fetchMock = vi.fn(async () => json(fixture("snowflake-statement.json")));
    const rows = await runSnowflakeStatement(
      config,
      "SELECT ... WHERE REGION = ?",
      { "1": { type: "TEXT", value: "EU" } },
      fetchMock as never,
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://myorg-acct.snowflakecomputing.com/api/v2/statements");
    expect((init.headers as Record<string, string>)["X-Snowflake-Authorization-Token-Type"]).toBe("KEYPAIR_JWT");
    expect(JSON.parse(init.body as string)).toMatchObject({
      bindings: { "1": { type: "TEXT", value: "EU" } },
      role: "ATLAS_READONLY",
    });
    expect(rows[1]).toMatchObject({ fiscal_quarter: "2026-Q3", revenue_eur: "21889100.00" });
  });
});

describe("FX tool", () => {
  it("parses a recorded Frankfurter (ECB) response", async () => {
    const q = await frankfurterQuote("EUR", "USD", (async () => json(fixture("frankfurter-latest.json"))) as never);
    expect(q).toMatchObject({ base: "EUR", quote: "USD", rate: 1.0711, date: "2026-12-17" });
  });

  it("labels fixture rates and inverts pairs deterministically", () => {
    expect(fixtureQuote("USD", "EUR")).toMatchObject({
      rate: Number((1 / 1.0711).toFixed(6)),
      source: expect.stringContaining("DEMO"),
    });
    expect(fixtureQuote("EUR", "XYZ")).toBeNull();
  });
});

describe("keyword query construction", () => {
  it("separates language words from exact identifiers", () => {
    expect(buildTsQueries("How do I fix ERR-DEPLOY-4012 in release 2.4?")).toEqual({
      words: "how | do | fix | in | release",
      identifiers: "'err-deploy-4012' | '2.4'",
    });
  });

  it("cannot inject tsquery operators", () => {
    const q = buildTsQueries("policy' | !secret & (x");
    expect(q.words).toBe("policy | secret"); // operators and 1-letter tokens are dropped
    expect(q.identifiers).toBeNull();
  });
});

describe("log redaction", () => {
  it("never logs content fields by default", () => {
    expect(redact({ question: "What is the salary of Alice?", documentId: "d1", nested: { content: "secret" } }, false)).toEqual({
      question: "[redacted 28 chars]",
      documentId: "d1",
      nested: { content: "[redacted 6 chars]" },
    });
  });
});
