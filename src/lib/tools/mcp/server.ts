/**
 * Atlas MCP server: exposes live tools through the Model Context Protocol.
 *
 * MCP standardizes *how* a host discovers and calls tools (JSON-RPC, tool
 * schemas, transports). It does NOT decide who may call what: this server
 * authorizes every call against the identity it was created for. In the web
 * app the server is instantiated per request, bound to the caller's
 * principal, and connected through an in-memory transport (same process, real
 * protocol messages). `npm run mcp:server` exposes the same tools over stdio
 * to external MCP hosts with a fixed, read-only service identity.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchIssues, type JiraClientConfig } from "@/lib/tools/jira";

export interface McpCaller {
  /** Atlas groups of the caller. */
  groups: string[];
  role: "admin" | "member" | "viewer" | "service";
}

export const JIRA_ALLOWED_GROUPS = ["engineering", "product"];

export function createAtlasMcpServer(caller: McpCaller, jira: JiraClientConfig): McpServer {
  const server = new McpServer({ name: "atlas-tools", version: "1.0.0" });

  server.registerTool(
    "jira_search_issues",
    {
      title: "Search Jira issues",
      description:
        "Read-only search of issues in the configured Jira project, optionally filtered by release (fixVersion) and open status.",
      inputSchema: {
        release: z
          .string()
          .regex(/^\d+\.\d+(\.\d+)?$/)
          .nullable()
          .describe("Release such as 2.4, or null"),
        openOnly: z.boolean().describe("Only issues whose status category is not Done"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ release, openOnly }) => {
      const allowed =
        caller.role === "admin" || caller.role === "service" || caller.groups.some((g) => JIRA_ALLOWED_GROUPS.includes(g));
      if (!allowed) {
        return {
          isError: true,
          content: [{ type: "text", text: "Not authorized: Jira search requires the engineering or product group." }],
        };
      }
      const { issues, source, jql } = await searchIssues(jira, { release, openOnly });
      return {
        content: [{ type: "text", text: JSON.stringify({ source, jql, issues }) }],
        structuredContent: { source, jql, issues },
      };
    },
  );

  return server;
}
