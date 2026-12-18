/**
 * Jira Cloud issue search — live data, queried at answer time.
 *
 * Why live and not indexed? Issue status changes many times a day; an
 * indexed copy is stale by design and "which tickets are open?" is a
 * structured filter (JQL), not a semantic similarity problem. Index Jira only
 * for long-lived, descriptive content (e.g. resolved incident write-ups).
 *
 *   GET /rest/api/3/search/jql?jql=...&fields=...&maxResults=50&nextPageToken=...
 *   Auth: Basic <email:API token>, or OAuth 2.0 (3LO) to act as the user.
 *
 * ⚠ JIRA_MODE=live requires credentials and is not exercised by the test
 * suite; JIRA_MODE=fixture serves tests/fixtures/connectors/jira-search.json
 * (shaped like the documented response) and is labelled as such.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { httpJson } from "@/lib/connectors/http";

export interface JiraIssue {
  key: string;
  summary: string;
  status: string;
  statusCategory: string;
  priority: string | null;
  assignee: string | null;
  fixVersions: string[];
  updated: string;
}

interface SearchResponse {
  issues: {
    key: string;
    fields: {
      summary: string;
      status: { name: string; statusCategory: { key: string; name: string } };
      priority?: { name: string } | null;
      assignee?: { displayName: string } | null;
      fixVersions?: { name: string }[];
      updated: string;
    };
  }[];
  nextPageToken?: string;
  isLast?: boolean;
}

/** JQL built from validated arguments only — never from free text. */
export function buildJql(projectKey: string, args: { release: string | null; openOnly: boolean }): string {
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(projectKey)) throw new Error("invalid project key");
  const clauses = [`project = ${projectKey}`];
  if (args.release) {
    if (!/^\d+\.\d+(\.\d+)?$/.test(args.release)) throw new Error("invalid release");
    clauses.push(`fixVersion = "${args.release}"`);
  }
  if (args.openOnly) clauses.push("statusCategory != Done");
  return `${clauses.join(" AND ")} ORDER BY priority DESC, updated DESC`;
}

function mapIssues(r: SearchResponse): JiraIssue[] {
  return r.issues.map((i) => ({
    key: i.key,
    summary: i.fields.summary,
    status: i.fields.status.name,
    statusCategory: i.fields.status.statusCategory.key,
    priority: i.fields.priority?.name ?? null,
    assignee: i.fields.assignee?.displayName ?? null,
    fixVersions: (i.fields.fixVersions ?? []).map((v) => v.name),
    updated: i.fields.updated,
  }));
}

export interface JiraClientConfig {
  mode: "fixture" | "live";
  baseUrl?: string;
  email?: string;
  apiToken?: string;
  projectKey: string;
  fetch?: typeof fetch;
}

export async function searchIssues(
  c: JiraClientConfig,
  args: { release: string | null; openOnly: boolean },
): Promise<{ issues: JiraIssue[]; source: string; jql: string }> {
  const jql = buildJql(c.projectKey, args);
  if (c.mode === "fixture") {
    const raw = JSON.parse(
      await readFile(path.resolve(process.cwd(), "tests/fixtures/connectors/jira-search.json"), "utf8"),
    ) as SearchResponse;
    // Apply the same filters the JQL expresses, so fixture answers are coherent.
    const issues = mapIssues(raw).filter(
      (i) => (!args.openOnly || i.statusCategory !== "done") && (!args.release || i.fixVersions.includes(args.release)),
    );
    return { issues, source: "DEMO Jira fixture (not live)", jql };
  }
  if (!c.baseUrl || !c.email || !c.apiToken)
    throw new Error("JIRA_MODE=live requires JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN");
  const issues: JiraIssue[] = [];
  let token: string | undefined;
  do {
    const url = new URL(`${c.baseUrl.replace(/\/$/, "")}/rest/api/3/search/jql`);
    url.searchParams.set("jql", jql);
    url.searchParams.set("fields", "summary,status,priority,assignee,fixVersions,updated");
    url.searchParams.set("maxResults", "50");
    if (token) url.searchParams.set("nextPageToken", token);
    const r = await httpJson<SearchResponse>(url.toString(), {
      fetch: c.fetch ?? fetch,
      headers: { Authorization: `Basic ${Buffer.from(`${c.email}:${c.apiToken}`).toString("base64")}` },
    });
    issues.push(...mapIssues(r));
    token = r.isLast === false ? r.nextPageToken : undefined;
  } while (token && issues.length < 200);
  return { issues, source: `Jira Cloud (${new URL(c.baseUrl).host})`, jql };
}
