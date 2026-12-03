import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { JSDOM } from "jsdom";
import { SOCIAL_CARD } from "../../engine/scripts/brand/render.ts";
import { readClaims } from "../../engine/scripts/brand/claims.ts";
import { readWords } from "../../engine/scripts/brand/words.ts";
import { buildStatus } from "../../scripts/floor/status.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("brand build publishes the same judged claims and commit on the social card and claims page", async (t) => {
  const site = mkdtempSync(join(tmpdir(), "bridlewise-judged-card-"));
  t.after(() => rmSync(site, { recursive: true, force: true }));
  for (const page of ["floor/claims.md", "social/card.html"]) {
    mkdirSync(dirname(join(site, page)), { recursive: true });
    copyFileSync(join(ROOT, "docs", page), join(site, page));
  }
  const page = (path, selector) => {
    const root = JSDOM.fragment(readFileSync(join(site, path), "utf8")).querySelector(selector);
    assert.ok(root, `${path} is missing ${selector}`);
    return root;
  };
  const claims = readClaims(ROOT), words = readWords(ROOT);
  const first = "1".repeat(40), second = "2".repeat(40);
  const offline = await buildStatus({ root: ROOT, offline: true });
  assert.equal(offline.promotion.state, "unknown");
  const snapshot = (commit, checks) => ({ schemaVersion: offline.schemaVersion, source: { commit }, checks });
  const scenarios = [
    [snapshot(first, [
      { id: "ci", status: "pass", headSha: first },
      { id: "secret", status: "fail", headSha: first },
      { id: "codeql", status: "pass", headSha: second },
    ]), ["ci"]],
    [snapshot(second, [
      { id: "secret", status: "pass", headSha: second },
      { id: "codeql", status: "pass", headSha: second },
    ]), ["secret", "codeql"]],
    [offline, []],
  ];
  // Rebuild the same two shells at each commit. Stale fields from a preceding pass must disappear.
  for (const [status, passing] of scenarios) {
    const checksPath = join(site, "status.json");
    writeFileSync(checksPath, JSON.stringify(status));
    const result = JSON.parse(execFileSync(process.execPath,
      ["engine/scripts/brand/cli.ts", "build", "--site", site, "--checks", checksPath], { cwd: ROOT, encoding: "utf8" }));
    const ledger = page("floor/claims.md", ".floor-claims");
    const card = page("social/card.html", ".social-card");
    assert.equal(result.commit, status.source.commit);
    assert.equal(ledger.dataset.commit, status.source.commit);
    assert.equal(card.dataset.commit, status.source.commit);
    assert.equal(card.querySelector("h1")?.textContent.trim(), words.promise);
    assert.ok(card.textContent.includes(words.status));
    const counts = { holds: 0, retracted: 0, designed: 0, "not-claimed": 0 };
    const retracted = [];
    for (const claim of claims) {
      const verdict = claim.kind === "holds-when-green"
        ? (claim.checks.every(id => passing.includes(id)) ? "holds" : "retracted")
        : claim.kind;
      counts[verdict]++;
      if (verdict === "retracted") retracted.push(claim.id);
    }
    const expectedRows = [
      ["Claims that hold", counts.holds], ["Retracted until their checks pass", counts.retracted],
      ["Designed, not built", counts.designed], ["Not claimed", counts["not-claimed"]],
    ];
    assert.deepEqual([...card.querySelectorAll("dt")].map(term => term.textContent), expectedRows.map(([label]) => label));
    const expectedAlt = [
      `${words.name}. ${words.promise}`, ...expectedRows.map(([label, count]) => `${label}: ${count}.`),
      `${words.status} ${words.license}.`,
    ].join(" ");
    const preview = readFileSync(join(site, "_includes/social-preview.html"), "utf8");
    const metadata = JSDOM.fragment(preview);
    const fallback = [
      "{% else %}",
      `{% assign share_image = '/${SOCIAL_CARD.files.logbook}' %}{% capture share_alt %}${expectedAlt}{% endcapture %}`,
      "{% endif %}",
    ].join("\n");
    assert.ok(metadata.textContent.includes(fallback), "the default image captures the complete judged text alternative");
    for (const selector of ['meta[property="og:image:alt"]', 'meta[name="twitter:image:alt"]']) {
      assert.equal(metadata.querySelector(selector)?.getAttribute("content"), "{{ share_alt }}");
    }
    for (const verdict of ["designed", "not-claimed"]) {
      const label = card.querySelector(`dd[data-verdict="${verdict}"]`).previousElementSibling.textContent;
      for (const cell of ledger.querySelectorAll(`tr[data-verdict="${verdict}"] td:last-child`)) assert.equal(cell.textContent, label);
    }
    assert.deepEqual(result.retracted.toSorted(), retracted.toSorted());
    assert.equal(ledger.querySelectorAll("tbody tr").length, claims.length);
    for (const [verdict, count] of Object.entries(counts)) {
      assert.equal(ledger.querySelectorAll(`tbody tr[data-verdict="${verdict}"]`).length, count, verdict);
      const cells = [...card.querySelectorAll(`dd[data-verdict="${verdict}"]`)];
      assert.deepEqual(cells.map(cell => cell.textContent.trim()), [String(count)], verdict);
    }
  }
});
