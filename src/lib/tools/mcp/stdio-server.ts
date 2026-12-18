/**
 * Stdio entry point: lets an external MCP host (an IDE, a desktop assistant)
 * use Atlas tools. Runs with a fixed read-only *service* identity — the host's
 * end-user identity is not propagated over stdio, so only tools that are safe
 * for that service identity should be exposed here.
 *
 *   npm run mcp:server
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAtlasMcpServer } from "./server";

const server = createAtlasMcpServer(
  { groups: [], role: "service" },
  {
    mode: process.env.JIRA_MODE === "live" ? "live" : "fixture",
    baseUrl: process.env.JIRA_BASE_URL,
    email: process.env.JIRA_EMAIL,
    apiToken: process.env.JIRA_API_TOKEN,
    projectKey: process.env.JIRA_PROJECT_KEY ?? "ATL",
  },
);
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(error);
  process.exit(1);
});
