/** Build-only authored fixture inputs through canonical registration and Git owners. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { editorToolEntries, normalizeToolInputSchema } from "../server/tools/tool-manifest-data.ts";
import { createBuiltInToolManifestEntries } from "../engine/src/tools/built-in-tool-manifest.ts";
import { validateToolManifestEntry } from "../engine/src/tools/tool-manifest.ts";
import { createWriteSetDeniedFeedback, feedbackToStructured } from "../engine/src/editor/edit-feedback.ts";
import type { WorktreeGitPort } from "../engine/src/git/worktree-port.ts";
import { resolvePreimageToRange } from "../engine/src/editor/edit-resolve.ts";
import { computeEdit } from "../engine/src/editor/edit-operations.ts";
import { projectToolPresentation } from "../shared/tool-presentation.ts";
import { CODING_EXAMPLE, type CodingFixtureRecording } from "../src/demo/fixture.ts";
import { runCpuBounded } from "../engine/src/process/supervised-run.ts";
import { projectEnvironment, CHECKOUT_COMMAND_ENVIRONMENT } from "../engine/src/process/environment-projection.ts";
import type { SubprocessBounds } from "../engine/src/process/subprocess-bounds.ts";
import { persistableText } from "../engine/src/privacy/evidence-handler.ts";

/** No model or tool executor is started. Fixed public sample checks run only during the build. */
export async function codingFixtureRecording(outputParent: string, git: Pick<WorktreeGitPort, "diffNoIndex">, timeoutMs: number, bounds: SubprocessBounds, run: typeof runCpuBounded = runCpuBounded): Promise<CodingFixtureRecording> {
  const editors = editorToolEntries();
  const commands = createBuiltInToolManifestEntries().filter((entry) => entry.outputShape === "command" && entry.capabilities.includes("execute"));
  if (editors.length !== 1 || commands.length !== 1) throw new TypeError("The public example needs unambiguous canonical editor and command registrations");
  const entries = [...editors, ...commands].map(normalizeToolInputSchema);
  for (const entry of entries) {
    const violations = validateToolManifestEntry(entry);
    if (violations.length !== 0) throw new TypeError("The public example has an invalid canonical tool registration: " + violations.join("; "));
  }
  const resolved = resolvePreimageToRange(CODING_EXAMPLE.before, CODING_EXAMPLE.oldString, { healCascadeEnabled: false });
  if (!resolved.ok) throw new TypeError("The authored coding example edit no longer matches its source");
  const after = computeEdit(CODING_EXAMPLE.before, { kind: "replaceRange", startByte: resolved.startByte, endByte: resolved.endByte, text: CODING_EXAMPLE.newString }).newContent;
  const scratch = mkdtempSync(join(outputParent, ".bridlewise-demo-example-"));
  try {
    // Diagnostics keep their actual sample-relative locations, not this
    // builder's private scratch coordinates. The existing persistence owner
    // still redacts any sensitive span in the retained command output.
    const publicOutput = (value: Buffer): string => persistableText(value.toString("utf8")
      .replaceAll(`${pathToFileURL(scratch).href}/`, "./")
      .replaceAll(`${scratch}${sep}`, "./"));
    mkdirSync(join(scratch, "a"), { mode: 0o700 });
    mkdirSync(join(scratch, "b"), { mode: 0o700 });
    writeFileSync(join(scratch, "a", CODING_EXAMPLE.path), CODING_EXAMPLE.before, { flag: "wx", mode: 0o600 });
    writeFileSync(join(scratch, "b", CODING_EXAMPLE.path), after, { flag: "wx", mode: 0o600 });
    for (const folder of ["a", "b"]) writeFileSync(join(scratch, folder, CODING_EXAMPLE.checkPath), CODING_EXAMPLE.checkSource, { flag: "wx", mode: 0o600 });
    const patch = git.diffNoIndex({ cwd: scratch, beforePath: "a/" + CODING_EXAMPLE.path, afterPath: "b/" + CODING_EXAMPLE.path, timeoutMs });
    if (patch.length === 0) throw new TypeError("The authored example change produced no patch");
    const check = async (folder: "a" | "b", expectedStatus: number): Promise<CodingFixtureRecording["checks"]["before"]> => {
      const result = await run(process.execPath, CODING_EXAMPLE.checkArguments, {
        cwd: join(scratch, folder), env: projectEnvironment(process.env, CHECKOUT_COMMAND_ENVIRONMENT), bounds,
      });
      if (result.ending !== "exited" || result.signal !== null || result.status !== expectedStatus) {
        throw new TypeError(`The ${folder === "a" ? "original" : "corrected"} sample check did not finish as expected: ${result.ending}, status ${String(result.status)}, signal ${String(result.signal)}`);
      }
      return { exitCode: result.status, stdout: publicOutput(result.stdout), stderr: publicOutput(result.stderr), cancelled: false };
    };
    const before = await check("a", 1);
    const corrected = await check("b", 0);
    return {
      tools: entries.map(projectToolPresentation),
      patch,
      refusal: { success: false, path: "package.json", feedback: feedbackToStructured(createWriteSetDeniedFeedback("package.json", CODING_EXAMPLE.path)) },
      checks: { before, after: corrected },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
