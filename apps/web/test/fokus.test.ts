import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FokusConnect } from "../components/fokus-dialog";
import { AppIcon } from "../components/app-icons";

test("Fokus renders its bundled app icon without a Composio logo lookup", () => {
  const html = renderToStaticMarkup(createElement(AppIcon, { toolkit: "fokus", size: 22 }));
  expect(html).toContain('src="/fokus-icon.svg"');
  expect(html).not.toContain("composio.dev");
  expect(Bun.file(new URL("../public/fokus-icon.svg", import.meta.url)).size).toBeGreaterThan(0);
});

test("the Fokus connection button submits the required server address", () => {
  const html = renderToStaticMarkup(createElement(FokusConnect, { url: "", busy: false, connect: () => {} }));
  expect(html).toMatch(/<form\b/);
  expect(html).toMatch(/<input[^>]*name="url"/);
  expect(html).toMatch(/<input[^>]*required/);
  expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Connect Fokus<\/button>/);
});

test("a connection error stays next to the address in the Fokus form", () => {
  const html = renderToStaticMarkup(createElement(FokusConnect, { url: "https://fokus.example.com", busy: false, error: "Check this address.", connect: () => {} }));
  expect(html).toContain('aria-invalid="true"');
  expect(html).toContain('role="alert"');
  expect(html).toContain("Check this address.");
});
