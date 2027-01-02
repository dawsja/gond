import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FokusConnect } from "../components/fokus-card";

test("the Fokus connection button submits the required server address", () => {
  const html = renderToStaticMarkup(createElement(FokusConnect, { url: "", busy: false, connect: () => {} }));
  expect(html).toMatch(/<form\b/);
  expect(html).toMatch(/<input[^>]*name="url"/);
  expect(html).toMatch(/<input[^>]*required/);
  expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Connect Fokus<\/button>/);
});
