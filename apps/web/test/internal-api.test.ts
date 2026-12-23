import { expect, test } from "bun:test";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_MESSAGE_BODY_BYTES } from "@gond/shared";
import { NextRequest } from "next/server";
import nextConfig from "../next.config";
import { proxy } from "../proxy";
import { isInternalApiPath } from "../lib/internal-api";

test("the LLM and MCP proxies are refused from outside", () => {
  for (const path of ["/api/llm", "/api/llm/anthropic/v1/messages", "/api/mcp/mcp_1/mcp", "/api/mcp", "/API/LLM/openai", "/api//llm/openai", "/api/%6Clm/openai/responses", "/api/%256Dcp/x/mcp", "/api/mcp%2Fx/mcp", "/api/./llm/anthropic/v1/messages", "/api/x/../llm/anthropic/v1/messages", "/api/%2e/llm/x", "/api/%2E%2E/api/mcp/x", "/api/a/%2e%2e/mcp/x/mcp", "/api/%252e/llm/x", "/api\\..\\api/llm/x"]) {
    expect(isInternalApiPath(path)).toBe(true);
  }
});

test("the proxy forwards a full multipart message, rejects oversized bodies and keeps internal routes private", () => {
  const post = (path: string, size: number) => proxy(new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-length": String(size), "content-type": "multipart/form-data; boundary=test" },
  }));
  const path = "/api/threads/t-1/messages";
  const size = MAX_ATTACHMENTS * MAX_ATTACHMENT_BYTES + 4096;
  expect(nextConfig.experimental?.proxyClientMaxBodySize).toBeGreaterThanOrEqual(size);
  expect(post(path, size).headers.get("x-middleware-rewrite")).toEndWith(path);
  expect(post(path, MAX_MESSAGE_BODY_BYTES + 1).status).toBe(413);
  expect(post("/api/mcp/private", size).status).toBe(404);
  expect(post("/api/llm/private", MAX_MESSAGE_BODY_BYTES + 1).status).toBe(404);
});

test("everything else under /api still goes through", () => {
  for (const path of ["/api", "/api/me", "/api/mcp-servers", "/api/mcp-servers/oauth/callback", "/api/mcp-servers/mcp_1/login", "/api/models", "/api/providers", "/api/llmish", "/api/threads/llm", "/api/./me", "/api/threads/../me"]) {
    expect(isInternalApiPath(path)).toBe(false);
  }
});
