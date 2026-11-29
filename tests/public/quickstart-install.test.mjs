import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseProse } from "../../shared/markdown.ts";
import { shellCommands, shellWords } from "../helpers/network-install.ts";
import { createRepoWithCommit, mkGitTempDir, TEST_CONFIG, withGitAdapter } from "../../engine/test/support/git-fixtures.ts";
import { gitOutput, nativeObjectRepository } from "../../engine/src/git/tree-reader.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPOSITORY_URL_INPUT = "{{ site.repository_url }}";

// This binds the documentation's declared URL input to an owned local source.
// It tests the actual documented commands with native Git, not Liquid/Jekyll
// rendering. No installation or later command in the code block is executed.
for (const sourceName of ["bridlewise-testing.git", "renamed-harness.git", "bridlewise.git"]) {
  test(`the quickstart clone and cd reach the cloned commit from ${sourceName}`, () => {
    const blocks = parseProse(readFileSync(join(ROOT, "docs/quickstart.md"), "utf8"));
    const installs = blocks.filter((block) => block.type === "code" && shellCommands(block.code).some((command) => {
      const words = shellWords(command);
      return words[0] === "git" && words[1] === "clone";
    }));
    assert.equal(installs.length, 1, "the actual quickstart has one clone/install code block");
    const install = installs[0].code;
    assert.equal(install.split(REPOSITORY_URL_INPUT).length, 2, "the install block declares exactly one repository URL input");

    withGitAdapter((git, runtime, root) => {
      const source = createRepoWithCommit(git, root, sourceName);
      const sourceUrl = pathToFileURL(source).href;
      assert.ok(sourceUrl.endsWith(".git"));
      // The document appends .git after its URL input. Preserve that suffix:
      // bind the slot to the source URL without changing the command itself.
      const commands = shellCommands(install.replace(REPOSITORY_URL_INPUT, sourceUrl.slice(0, -".git".length)));
      const clone = shellWords(commands[0]);
      const changeDirectory = shellWords(commands[1]);
      assert.deepEqual(clone.slice(0, 2), ["git", "clone"]);
      assert.equal(clone[2], sourceUrl, "only the declared source URL is bound to the local fixture");
      assert.equal(changeDirectory[0], "cd");
      assert.equal(changeDirectory.length, 2);
      const cloneRoot = mkGitTempDir("quickstart-clone");
      const native = { executable: runtime.gitPath, timeoutMs: TEST_CONFIG.timeouts.fetchMs };
      // Use the real argv, including its actual optional destination. The
      // adapter's clone request requires a target and would mask this defect.
      gitOutput(nativeObjectRepository({ ...native, root: cloneRoot }), clone.slice(1), {
        environment: { GIT_ALLOW_PROTOCOL: "file" },
      });
      const entered = resolve(cloneRoot, changeDirectory[1]);
      const checkedOut = nativeObjectRepository({ ...native, root: entered });
      assert.equal(
        gitOutput(checkedOut, ["rev-parse", "--show-toplevel"]).stdout.toString("utf8").trim(),
        realpathSync(entered),
      );
      assert.equal(
        gitOutput(checkedOut, ["rev-parse", "HEAD"]).stdout.toString("ascii").trim(),
        gitOutput(nativeObjectRepository({ ...native, root: source }), ["rev-parse", "HEAD"]).stdout.toString("ascii").trim(),
        "the following cd must enter the repository that the documented clone created",
      );
    });
  });
}
