/**
 * MCP client side, as used by the chat pipeline: connect to the Atlas MCP
 * server over an in-memory transport, discover tools, call one, and turn the
 * result into numbered evidence.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { EvidenceItem } from "@/lib/ai/types";
import type { Principal } from "@/lib/auth/principal";
import { getConfig } from "@/lib/config";
import { withSpan } from "@/lib/telemetry/tracing";
import type { JiraIssue } from "@/lib/tools/jira";
import { createAtlasMcpServer } from "./server";

export async function callAtlasMcpTool(
  principal: Principal,
  tool: "jira_search_issues",
  args: { release: string | null; openOnly: boolean },
  ordinal: number,
): Promise<EvidenceItem> {
  return withSpan("atlas.tool.mcp", { "atlas.mcp.server": "atlas-tools", "atlas.mcp.tool": tool }, async () => {
    const c = getConfig();
    const server = createAtlasMcpServer(
      { groups: principal.groups, role: principal.role },
      {
        mode: c.JIRA_MODE,
        baseUrl: c.JIRA_BASE_URL,
        email: c.JIRA_EMAIL,
        apiToken: c.JIRA_API_TOKEN,
        projectKey: c.JIRA_PROJECT_KEY,
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "atlas-web", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      if (!tools.some((t) => t.name === tool)) throw new Error(`MCP tool ${tool} not available`);
      const result = await client.callTool({ name: tool, arguments: args });
      const text = (result.content as { type: string; text?: string }[]).find((p) => p.type === "text")?.text ?? "";
      if (result.isError) {
        return { ordinal, kind: "tool", toolName: `mcp:${tool}`, label: "Jira (via MCP)", content: text };
      }
      const data = result.structuredContent as { source: string; jql: string; issues: JiraIssue[] };
      const scope = args.release ? `release ${args.release}` : "the project";
      const lines = data.issues.length
        ? data.issues.map((i) => `${i.key} (${i.priority ?? "no priority"}, ${i.status}): ${i.summary}.`)
        : [`No ${args.openOnly ? "open " : ""}issues were found for ${scope}.`];
      return {
        ordinal,
        kind: "tool",
        toolName: `mcp:${tool}`,
        label: `Jira issues for ${scope} — ${data.source}`,
        content: `There are ${data.issues.length} ${args.openOnly ? "open " : ""}Jira issues for ${scope}. ${lines.join(" ")}`,
        asOf: new Date().toISOString(),
      };
    } finally {
      await client.close();
      await server.close();
    }
  });
}
