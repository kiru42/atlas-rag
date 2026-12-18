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

  /**
   * A fake Confluence site: routes request paths to fixtures (query string
   * ignored, except the group id of /group/by-id); anything else is a 404,
   * like the real API.
   */
  function confluenceSite(routes: Record<string, unknown>) {
    return vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.pathname === "/wiki/rest/api/group/by-id") {
        const group = f.groupsById[u.searchParams.get("id") ?? ""];
        return group ? json(group) : json({ message: "not found" }, 404);
      }
      return u.pathname in routes ? json(routes[u.pathname]) : json({ message: "not found" }, 404);
    });
  }
  const child = { sourceItemId: "1002" } as never;

  it("a child page inherits the view restriction of its restricted parent", async () => {
    const fetchMock = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": f.ancestorsOf1002,
      "/wiki/api/v2/pages/1001/restriction-state": f.stateViewRestricted,
      "/wiki/api/v2/pages/1001/permissions": f.readPermissionsLeadsAndSre,
      "/wiki/api/v2/pages/1002/restriction-state": f.stateOpen,
    });
    const principals = await new ConfluenceConnector().getPermissions(ctx({ fetch: fetchMock as never }), child);
    // Not the space default (group:engineering): only the parent's readers.
    expect(principals.sort()).toEqual(["group:engineering-leads", "group:sre"]);
  });

  it("intersects the readers of every view-restricted level and ignores users and edit-only restrictions", async () => {
    const fetchMock = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": f.ancestorsOf1002,
      "/wiki/api/v2/pages/1001/restriction-state": f.stateViewRestricted,
      "/wiki/api/v2/pages/1001/permissions": f.readPermissionsLeadsAndSre,
      "/wiki/api/v2/pages/1002/restriction-state": f.stateViewRestricted,
      "/wiki/api/v2/pages/1002/permissions": f.readPermissionsLeadsAndEngineering,
    });
    const c = new ConfluenceConnector();
    expect(await c.getPermissions(ctx({ fetch: fetchMock as never }), child)).toEqual(["group:engineering-leads"]);
    // Nothing is read from the deprecated v1 content-restrictions API.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/rest/api/content/"))).toBe(false);

    const editOnly = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": f.ancestorsOf1002,
      "/wiki/api/v2/pages/1001/restriction-state": f.stateEditRestricted,
      "/wiki/api/v2/pages/1002/restriction-state": f.stateOpen,
    });
    expect(await c.getPermissions(ctx({ fetch: editOnly as never }), child)).toEqual(["group:engineering"]); // space default

    const usersOnly = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": f.ancestorsOf1002,
      "/wiki/api/v2/pages/1001/restriction-state": f.stateViewRestricted,
      "/wiki/api/v2/pages/1001/permissions": f.readPermissionsUsersOnly,
      "/wiki/api/v2/pages/1002/restriction-state": f.stateOpen,
    });
    expect(await c.getPermissions(ctx({ fetch: usersOnly as never }), child)).toEqual([]); // admins only
  });

  it("gives a page without any view restriction in its chain the space default readers", async () => {
    const fetchMock = confluenceSite({
      "/wiki/api/v2/pages/1001/ancestors": f.ancestorsNone,
      "/wiki/api/v2/pages/1001/restriction-state": f.stateOpen,
    });
    expect(
      await new ConfluenceConnector().getPermissions(ctx({ fetch: fetchMock as never }), { sourceItemId: "1001" } as never),
    ).toEqual(["group:engineering"]);
  });

  it("fails closed when the restriction chain cannot be read, and stops the sync on rejected credentials", async () => {
    const c = new ConfluenceConnector();
    const missingParentState = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": f.ancestorsOf1002,
      "/wiki/api/v2/pages/1002/restriction-state": f.stateOpen,
    }); // 404 on the parent's restriction state
    expect(await c.getPermissions(ctx({ fetch: missingParentState as never }), child)).toEqual([]);

    const embedAncestor = confluenceSite({
      "/wiki/api/v2/pages/1002/ancestors": { results: [{ id: "77", type: "embed" }], _links: {} },
      "/wiki/api/v2/pages/1002/restriction-state": f.stateOpen,
    });
    expect(await c.getPermissions(ctx({ fetch: embedAncestor as never }), child)).toEqual([]);

    const badRequest = vi.fn(async () => json({ message: "bad request" }, 400));
    expect(await c.getPermissions(ctx({ fetch: badRequest as never }), child)).toEqual([]);

    await expect(
      c.getPermissions(ctx({ fetch: (async () => json({ message: "unauthorized" }, 401)) as never }), child),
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
      // Graph: deltashowsharingchanges requires the two other preferences.
      Prefer: "deltashowremovedasdeleted, deltatraversepermissiongaps, deltashowsharingchanges",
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

  it("restarts a full enumeration from the Location header when the delta token expired (410 Gone)", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("token=expired"))
        return new Response(JSON.stringify(f.resyncGone), {
          status: 410,
          headers: { "content-type": "application/json", Location: f.resyncLocation },
        });
      if (url === f.resyncLocation) return json(f.delta1);
      if (url.includes("token=page2")) return json(f.delta2);
      throw new Error(`unexpected ${url}`);
    });
    const pages = await collect(
      connector.listChanges(
        ctx({
          scope: { driveId: "b!drive" },
          cursor: { deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=expired" },
          fetch: fetchMock as never,
        }),
      ),
    );
    expect(pages).toHaveLength(2);
    const id = pages[0]!.resync?.id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Every page of the fresh enumeration carries the same resync id; only the last one completes it.
    expect(pages.map((p) => p.resync)).toEqual([
      { id, complete: false },
      { id, complete: true },
    ]);
    // Interrupted mid-way, the next run resumes the SAME resync from the nextLink.
    expect(pages[0]!.cursor).toEqual({
      deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=page2",
      resyncId: id,
    });
    expect(pages[1]!.cursor).toEqual({ deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=final" });
  });

  it("resumes an interrupted resync with its id, and restarts from the drive root when 410 has no Location", async () => {
    const resume = vi.fn(async () => json(f.delta2));
    const [page] = await collect(
      connector.listChanges(
        ctx({
          scope: { driveId: "b!drive" },
          cursor: { deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=page2", resyncId: "r-1" },
          fetch: resume as never,
        }),
      ),
    );
    expect(page!.resync).toEqual({ id: "r-1", complete: true });

    const noLocation = vi.fn(async (url: string) => (url.includes("token=expired") ? json(f.resyncGone, 410) : json(f.delta2)));
    await collect(
      connector.listChanges(
        ctx({
          scope: { driveId: "b!drive" },
          cursor: { deltaLink: "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta?token=expired" },
          fetch: noLocation as never,
        }),
      ),
    );
    expect((noLocation.mock.calls[1] as unknown as [string])[0]).toBe(
      "https://graph.microsoft.com/v1.0/drives/b!drive/root/delta",
    );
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

  it("keeps counters under content keys (chat.answered logs evidence: <count>), still redacts content values", () => {
    expect(redact({ evidence: 4, chunk: 0, answer: true }, false)).toEqual({ evidence: 4, chunk: 0, answer: true });
    expect(redact({ evidence: [{ content: "secret" }], messages: { a: "b" } }, false)).toEqual({
      evidence: "[redacted]",
      messages: "[redacted]",
    });
  });
});
