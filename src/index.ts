#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DeepTapClient, type ApiResponse } from "./api-client.js";

const API_KEY = process.env.DEEPTAP_API_KEY;

// ---- result formatting -------------------------------------------------------

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function text(value: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function missingKey(): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "DEEPTAP_API_KEY is not set. Create a key at https://deeptap.io/dashboard/settings and pass it via the DEEPTAP_API_KEY environment variable.",
      },
    ],
  };
}

/**
 * Turn an API response into a tool result. Success returns the full body
 * (so the agent can read `data` and the `meta` block with plan/limits/rate_limit);
 * non-2xx is surfaced as an error with the API's error envelope.
 */
function toResult(res: ApiResponse): ToolResult {
  if (res.status === 204) return text({ ok: true });
  const result = text(res.body ?? { status: res.status });
  if (res.status < 200 || res.status >= 300) result.isError = true;
  return result;
}

async function run(fn: (client: DeepTapClient) => Promise<ApiResponse>): Promise<ToolResult> {
  if (!API_KEY) return missingKey();
  try {
    return toResult(await fn(new DeepTapClient(API_KEY)));
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: `Request failed: ${err instanceof Error ? err.message : String(err)}` }] };
  }
}

// ---- shared input shapes (snake_case, matching the REST API) ------------------

const iosCreate = {
  team_id: z.string().describe("Apple Team ID (10 chars)"),
  bundle_id: z.string().describe("App bundle identifier, e.g. com.example.app"),
  paths: z.array(z.string()).optional().describe("Universal-link path patterns (default ['*'])"),
  exclude_patterns: z.array(z.string()).optional(),
  fallback_url: z.string().optional().describe("HTTPS URL when the app is not installed"),
  app_store_url: z.string().optional().describe("HTTPS App Store URL"),
  enable_web_credentials: z.boolean().optional(),
};

const androidCreate = {
  package_name: z.string().describe("Android package name, e.g. com.example.app"),
  sha256_fingerprints: z.array(z.string()).describe("SHA-256 signing-cert fingerprints"),
  namespace: z.string().optional(),
  play_store_url: z.string().optional().describe("HTTPS Play Store URL"),
};

const iosUpdate = Object.fromEntries(
  Object.entries(iosCreate).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])
) as { [K in keyof typeof iosCreate]: z.ZodOptional<(typeof iosCreate)[K]> };

const androidUpdate = Object.fromEntries(
  Object.entries(androidCreate).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])
) as { [K in keyof typeof androidCreate]: z.ZodOptional<(typeof androidCreate)[K]> };

// ---- server ------------------------------------------------------------------

const server = new McpServer({ name: "deeptap-mcp", version: "0.1.0" });

server.registerTool(
  "get_account",
  {
    title: "Get DeepTap account",
    description:
      "Return the current DeepTap account, plan, and limits. Call this first to check the plan and how many domains/links are available before creating resources. Read the `meta` block for live usage and rate limits.",
    inputSchema: {},
  },
  () => run((c) => c.get("/me"))
);

server.registerTool(
  "list_domains",
  {
    title: "List domains",
    description: "List all DeepTap domains for the account, with their iOS/Android config and AASA/assetlinks URLs.",
    inputSchema: {},
  },
  () => run((c) => c.get("/domains"))
);

server.registerTool(
  "get_domain",
  {
    title: "Get domain",
    description: "Fetch one domain by id (e.g. 'dom_42'), including its iOS/Android settings and generated file URLs.",
    inputSchema: { id: z.string().describe("Domain id, e.g. dom_42") },
  },
  ({ id }) => run((c) => c.get(`/domains/${encodeURIComponent(id)}`))
);

server.registerTool(
  "create_domain",
  {
    title: "Create domain",
    description:
      "Create a DeepTap subdomain and configure iOS Universal Links and/or Android App Links. Pass `name` (the subdomain label, e.g. 'myapp' → myapp.deeptap.io). For working routing also set fallback_url and app_store_url / play_store_url. After creating, call verify_domain.",
    inputSchema: {
      name: z.string().describe("Subdomain label, e.g. 'myapp' for myapp.deeptap.io"),
      ios: z.object(iosCreate).optional(),
      android: z.object(androidCreate).optional(),
    },
  },
  ({ name, ios, android }) => run((c) => c.post("/domains", { name, ios, android }))
);

server.registerTool(
  "update_domain",
  {
    title: "Update domain",
    description:
      "Update a domain's iOS/Android configuration (partial — only the fields you pass change). iOS caches AASA aggressively; existing installs may take up to 24h to pick up changes.",
    inputSchema: {
      id: z.string().describe("Domain id, e.g. dom_42"),
      ios: z.object(iosUpdate).optional(),
      android: z.object(androidUpdate).optional(),
    },
  },
  ({ id, ios, android }) => run((c) => c.put(`/domains/${encodeURIComponent(id)}`, { ios, android }))
);

server.registerTool(
  "verify_domain",
  {
    title: "Verify domain (pre-flight)",
    description:
      "Fetch the domain's generated apple-app-site-association and assetlinks.json and check them against the configured app identifiers (reachable, valid JSON, appID/package match, fingerprints, paths). Run after create_domain/update_domain. Note: this checks what is verifiable server-side; rebuilding the app and on-device checks are still required.",
    inputSchema: { id: z.string().describe("Domain id, e.g. dom_42") },
  },
  ({ id }) => run((c) => c.get(`/domains/${encodeURIComponent(id)}/verify`))
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr only — stdout is the MCP transport channel.
  console.error("deeptap-mcp running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
