import { expect, spyOn, test } from "bun:test";
import { messageSender } from "../lib/send-message";

test("a lost reply reuses the send identifier, and a confirmed repeat or changed file gets its own", async () => {
  const send = messageSender("thread");
  const sent: string[] = [];
  let connected = false;
  const request = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    sent.push(body instanceof FormData ? String(body.get("clientMessageId")) : JSON.parse(String(body)).clientMessageId);
    if (!connected) throw new Error("offline");
    return Response.json({ message: { id: "received" } });
  }, { preconnect: fetch.preconnect }));
  try {
    await expect(send({ body: "Hi" })).rejects.toThrow();
    connected = true;
    await send({ body: "Hi" });
    await send({ body: "Hi" });
    expect(sent[0]).toBeTruthy();
    expect(sent[1]).toBe(sent[0]);
    expect(sent[2]).not.toBe(sent[0]);
    const file = new File(["first"], "a.txt");
    connected = false;
    await expect(send({ body: "", files: [file] })).rejects.toThrow();
    await expect(send({ body: "", files: [file] })).rejects.toThrow();
    connected = true;
    await send({ body: "", files: [new File(["other"], "a.txt")] });
    expect(sent[3]).toBe(sent[4]);
    expect(sent[4]).not.toBe(sent[5]);
  } finally {
    request.mockRestore();
  }
});
