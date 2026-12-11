import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { RENDERED_RULES, type Kit } from "../../scripts/rendered/rules.ts";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { runScripts: "outside-only" }) => { window: Window };
};
const kit: Kit = {
  elements: (root) => [...root.querySelectorAll("*")],
  describe: (element) => element.id,
};

function findings() {
  const rule = RENDERED_RULES.find((row) => row.id === "no-sideways-scroll");
  if (rule?.kind !== "page") throw new Error("The site width rule is missing");
  return rule.judge({ input: rule.input({ surface: "site", base: "" }) as never, surface: "site", top: true, record: null }, kit);
}

function width(element: Element, client: number, scroll: number) {
  Object.defineProperties(element, {
    clientWidth: { configurable: true, value: client },
    scrollWidth: { configurable: true, value: scroll },
  });
}

beforeEach(() => {
  const { window } = new JSDOM("", { runScripts: "outside-only" });
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("window", window);
});

afterEach(() => {
  window.close();
  vi.unstubAllGlobals();
});

test("a fitting page still reports clipped reading tables and shell commands", () => {
  document.body.innerHTML = `
    <article class="doc">
      <table id="evidence"><tbody><tr><td><a href="#record">Evidence</a></td></tr></tbody></table>
      <div class="language-bash"><pre id="command">git clone example</pre></div>
      <div class="language-text"><pre id="diagram">A ---- B</pre></div>
    </article>`;
  const blocks = document.querySelectorAll("[id]");
  width(document.documentElement, window.innerWidth, window.innerWidth);
  for (const block of blocks) width(block, 320, 480);
  expect(findings()).toEqual([expect.stringContaining("evidence"), expect.stringContaining("command")]);
  for (const block of blocks) width(block, 320, 320);
  expect(findings()).toEqual([]);
});

test("page-wide overflow is still reported when the article fits", () => {
  width(document.documentElement, window.innerWidth, window.innerWidth + 100);
  expect(findings()).toEqual([expect.stringContaining("the page scrolls sideways")]);
});

test("a fitting shell line remains readable when its Copy button is shown", () => {
  document.body.innerHTML = '<article class="doc"><div class="language-bash"><pre id="shell"><code>git clone example</code><button class="copy-code">Copy</button></pre></div></article>';
  const command = document.querySelector("pre")!;
  const button = document.querySelector("button")!;
  width(command, 320, 320);
  const line = { left: 10, right: 300, top: 30, bottom: 50 } as DOMRect;
  const bounds = vi.spyOn(button, "getBoundingClientRect");
  const range = document.createRange();
  Object.defineProperty(range, "getClientRects", { value: () => [line] });
  vi.spyOn(document, "createRange").mockReturnValue(range);

  bounds.mockReturnValue({ ...line, left: 275, right: 315 });
  expect(findings()).toEqual([expect.stringContaining("Copy button")]);
  bounds.mockReturnValue({ ...line, top: 0, bottom: 25 });
  expect(findings()).toEqual([]);
});

test("a table reuses its own headings at its measured narrow width and returns to columns as it grows", () => {
  document.body.innerHTML = `
    <article class="doc">
      <table><thead><tr><th></th><th>Evidence</th></tr></thead>
        <tbody><tr><td>Build</td><td><a href="#checks">Checks</a></td></tr></tbody></table>
      <table><thead><tr><th colspan="2">Group</th></tr></thead>
        <tbody><tr><td>First</td><td>Second</td></tr></tbody></table>
      <table><thead><tr><th><a href="#guide">Guide</a></th></tr></thead><tbody><tr><td>Entry</td></tr></tbody></table>
    </article>`;
  const [table, grouped, interactive] = document.querySelectorAll("table");
  if (!table || !grouped || !interactive) throw new Error("Fixture tables are missing");
  const originalLink = table.querySelector("a");
  let available = 320;
  Object.defineProperties(table, {
    clientWidth: { get: () => available },
    scrollWidth: { get: () => table.classList.contains("reading-rows") ? available : Math.max(480, available) },
  });
  const script = readFileSync(new URL("../../docs/assets/js/site.js", import.meta.url), "utf8");
  window.eval(script);
  expect(table.classList.contains("reading-rows")).toBe(true);
  expect(Array.from(table.rows[1]!.cells, (cell) => cell.dataset.readingLabel)).toEqual(["", "Evidence"]);
  expect(grouped.querySelector("[data-reading-label]")).toBeNull();
  expect(interactive.querySelector("[data-reading-label]")).toBeNull();
  available = 800;
  window.dispatchEvent(new window.Event("resize"));
  expect(table.classList.contains("reading-rows")).toBe(false);
  expect(table.querySelector("a")).toBe(originalLink);
});
