import { expect, test } from "bun:test";
import { calculatorSchema, dashboardSchema, type ArtifactVersion } from "@gond/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtifactCard } from "../components/artifacts/artifact-card";
import { ArtifactPreview } from "../components/artifacts/artifact-preview";
import { DashboardView } from "../components/artifacts/dashboard";
import { affectsArtifacts } from "../hooks/use-artifact-refresh";

const ref = { id: "art-123456789012", revision: 2, title: "Sales report", kind: "markdown" } as const;
const meta = { ...ref, author: "bot", createdAt: "2026-01-01", messageId: "m", restoredFrom: null, formatVersion: 1 } as const;
const render = (version: ArtifactVersion) => renderToStaticMarkup(createElement(ArtifactPreview, { version }));

test("dashboard rows and badges show escaped text, calendar dates, missing values and numeric formats", () => {
  const data = dashboardSchema.parse({ panels: [
    { type: "metric", title: "Latest", value: "2026-12-12", format: "date" },
    { type: "metric", title: "Complete", value: 97.5, format: "percent" },
    { type: "metric", title: "Checksum", value: "<b>Passed</b>", status: "success" },
    { type: "table", title: "Jobs", columns: ["Name", "Count", "Encrypted", "Check"], rows: [
      ["<script>bad</script>", 1200, true, { value: "Missing", status: "warning" }], ["Vault", 0, false, null],
    ] },
    { type: "table", title: "Costs", format: "currency", labels: ["Jan"], series: [{ label: "USD", values: [3] }] },
  ] });
  const html = renderToStaticMarkup(createElement(DashboardView, { data }));
  for (const text of ["2026-12-12", "Dec 12, 2026", "97.5%", "&lt;b&gt;Passed", "tone-ok", 'aria-label="Jobs"', "1,200", "Yes", "No data", "Missing", "tone-warn", "$3.00"]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/<script>|<b>/);
});

test("a live reply leaves the viewer alone until a matching revision is published or removed", () => {
  const thread = { topic: "thread", threadId: "chat" } as const;
  const revision = { ...thread, artifactId: ref.id };
  expect(affectsArtifacts({ ...thread, topic: "writing", botId: "bot", text: "Working" }, "chat", ref.id)).toBe(false);
  expect(affectsArtifacts(thread, "chat", ref.id)).toBe(false);
  expect(affectsArtifacts(revision, "other")).toBe(false);
  expect(affectsArtifacts(revision, "chat", "another")).toBe(false);
  expect(affectsArtifacts(revision, "chat", ref.id)).toBe(true);
  expect(affectsArtifacts({ ...thread, cleared: true }, "chat", ref.id)).toBe(true);
  expect(affectsArtifacts(revision)).toBe(true);
  expect(affectsArtifacts({ topic: "open" }, "chat", ref.id)).toBe(true);
});

test("artifact cards escape titles, announce the pinned version and disable deleted versions", () => {
  const card = (removed?: true) => renderToStaticMarkup(createElement(ArtifactCard, {
    artifact: { ...ref, title: "<script>Title</script>", removed }, open: () => {},
  }));
  expect(card()).toContain("&lt;script&gt;Title&lt;/script&gt;");
  expect(card()).toContain("version 2");
  expect(card()).not.toContain("<script>");
  expect(card(true)).not.toContain("<button");
  expect(card(true)).toContain("Removed");
});

test("document mode renders static text and never installs chat actions, links or remote images", () => {
  const result = render({ ...meta, source: "# Heading\n\n[External](https://example.com)\n\n![Remote](https://example.com/image)\n\n::choices[Yes|No]\n\n<script>alert(1)</script>" });
  expect(result).toContain('role="heading"');
  expect(result).toContain("External");
  expect(result).toContain("Remote");
  expect(result).toContain("::choices");
  expect(result).not.toMatch(/<(script|a|button|img)\b/i);
});

test("only an opaque sandbox with a restrictive policy hosts static previews", () => {
  for (const kind of ["html", "svg"] as const) {
    const result = render({ ...meta, source: "<svg></svg>", kind });
    expect(result).toContain('sandbox=""');
    expect(result).toContain('referrerPolicy="no-referrer"');
    expect(result).not.toMatch(/allow-scripts|allow-same-origin|<svg>/);
    expect(result).toContain("default-src &#x27;none&#x27;");
    expect(result.indexOf("Content-Security-Policy")).toBeLessThan(result.indexOf("&lt;svg&gt;"));
  }
});

test("calculator renders typed inputs and labeled results, including undefined arithmetic", () => {
  const source = JSON.stringify({
    inputs: [{ id: "x", label: "Hours", min: 0, value: 2 }],
    outputs: [
      { label: "Fee", format: "currency", expression: { op: "*", left: { field: "x" }, right: 15 } },
      { label: "Invalid ratio", expression: { op: "/", left: 1, right: 0 } },
    ],
  });
  const result = render({ ...meta, kind: "calculator", source, data: calculatorSchema.parse(JSON.parse(source)) });
  expect(result).toContain('type="number"');
  expect(result).toContain('aria-label="Fee"');
  expect(result).toContain("$30.00");
  expect(result).toContain("Unavailable");
});
