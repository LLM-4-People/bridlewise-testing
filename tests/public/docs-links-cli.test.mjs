import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { directoryGitEnvironment } from "../../engine/src/git/repository-ownership.ts";
import { withTempDir } from "../../engine/test/support/temp-dir.ts";

const CHECKER = fileURLToPath(new URL("../../scripts/check-docs-links.mjs", import.meta.url));

test("the docs links CLI refuses missing files and anchors, then passes their repairs", () => {
  withTempDir("bridlewise-docs-links-cli-", (root) => {
    const env = { ...directoryGitEnvironment(), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/guide.md"), "# Guide\n\n## Real section\n");
    writeFileSync(join(root, "README.md"), "[file](missing.md) [section](docs/guide.md#real-section)\n");
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    execFileSync("git", ["add", "README.md", "docs/guide.md"], { cwd: root, env });

    const check = () => {
      const result = spawnSync(process.execPath, [CHECKER], { cwd: root, env, encoding: "utf8" });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      return result;
    };

    // Drive the actual entry point: an unrelated startup failure cannot
    // satisfy the diagnostics, and each planted defect must fail alone.
    const missingFile = check();
    assert.equal(missingFile.status, 1, missingFile.stderr);
    assert.match(missingFile.stderr, /README\.md: missing\.md \(missing target\)/u);

    writeFileSync(join(root, "missing.md"), "# Previously missing\n");
    execFileSync("git", ["add", "missing.md"], { cwd: root, env });
    writeFileSync(join(root, "README.md"), "[file](missing.md) [section](docs/guide.md#missing-anchor)\n");
    const anchorOnly = check();
    assert.equal(anchorOnly.status, 1, anchorOnly.stderr);
    assert.doesNotMatch(anchorOnly.stderr, /README\.md: missing\.md/u);
    assert.match(anchorOnly.stderr, /README\.md: docs\/guide\.md#missing-anchor \(no heading/u);

    writeFileSync(join(root, "README.md"), "[file](missing.md) [section](docs/guide.md#real-section)\n");
    const repaired = check();
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(repaired.stderr, "");
    assert.match(repaired.stdout, /^docs links: clean \(\d+ Markdown files\)\r?\n$/u);
  });
});
