import { expect, test } from "bun:test";
import type { ProviderKind } from "@gond/shared";
import { nativeTurn, SteerQueue } from "../src/native.ts";

const batches = [
  ["browser", "Read"],
  ["computer"],
  ["browser"],
  ["computer", "browser"],
  ["text"],
  ["computer"],
  ["browser"],
  ["computer"],
];

function reply(kind: ProviderKind, round: number) {
  const calls = batches[round]?.map((name, i) => ({ name, id: `call_${round}_${i}` }));
  if (kind === "grok") {
    const output = calls?.map(({ name, id }) => ({ type: "function_call", name, call_id: id, arguments: "{}" }))
      ?? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }];
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output } })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  }
  if (kind === "openai") {
    const tool_calls = calls?.map(({ name, id }) => ({ type: "function", id, function: { name, arguments: "{}" } }));
    return Response.json({ choices: [{ message: { role: "assistant", ...(calls ? { tool_calls } : { content: "Done" }) } }] });
  }
  const content = calls?.map(({ name, id }) => ({ type: "tool_use", name, id, input: {} })) ?? [{ type: "text", text: "Done" }];
  return Response.json({ content, stop_reason: calls ? "tool_use" : "end_turn" });
}

const picture = (id: string) => Buffer.from(`picture-${id}`).toString("base64");

for (const kind of ["anthropic", "openai", "grok"] as const) {
  test(`${kind} retires old screenshots in batches while keeping attachments, other tools and steers`, async () => {
    const requests: string[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const body = await request.json() as { messages?: unknown[]; input?: unknown[] };
        requests.push(JSON.stringify(body.messages ?? body.input));
        return reply(kind, requests.length - 1);
      },
    });
    const steers = new SteerQueue();
    const tool = {
      description: "Test image",
      inputSchema: { type: "object", properties: {} },
      execute: async (_: unknown, id: string) => {
        if (id === "call_1_0") steers.push("Check the footer");
        return [{ type: "text", text: `result-${id}` }, { type: "image", mimeType: "image/jpeg", data: picture(id) }];
      },
    };
    try {
      const result = await nativeTurn({
        access: { kind, baseUrl: fake.url.origin, token: "test", upstream: kind === "anthropic" ? "https://api.anthropic.com" : undefined },
        model: "test", instructions: "Test", prompt: "Check these pages", steers,
        attachments: [{ name: "reference.jpg", mediaType: "image/jpeg", data: picture("attachment") }],
        tools: { browser: tool, computer: tool, Read: tool, text: { ...tool, execute: async () => "No picture" } },
      });
      expect(result.text).toBe("Done");
    } finally {
      fake.stop(true);
    }
    const shots = batches.flatMap((batch, round) => batch.flatMap((name, i) => name === "browser" || name === "computer" ? [`call_${round}_${i}`] : []));
    expect(requests.map((body) => shots.filter((id) => body.includes(picture(id))).length)).toEqual([0, 1, 2, 3, 2, 2, 3, 4, 2]);
    const last = requests.at(-1)!;
    expect(shots.filter((id) => last.includes(picture(id)))).toEqual(shots.slice(-2));
    expect(last).toContain(picture("attachment"));
    expect(last).toContain(picture("call_0_1"));
    expect(last).toContain("Check the footer");
    expect(last).toContain("No picture");
    expect(last).not.toContain('"content":[]');
    for (const id of shots) {
      expect(last).toContain(`result-${id}`);
      expect(last.split(`"${id}"`)).toHaveLength(3);
    }
    if (kind === "openai") expect(last.match(/the picture follows/g)).toHaveLength(3);
  });
}
