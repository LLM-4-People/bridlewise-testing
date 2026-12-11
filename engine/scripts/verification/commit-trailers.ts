/**
 * A COMMIT'S TRAILERS, AS GIT PARSES THEM — the one reader the commit doors
 * share (the `Lesson:` and `Test-deleted:` trailers, the DCO's `Signed-off-by:`
 * and every identity trailer).
 *
 * The values are git's own parse (`git interpret-trailers --parse --no-divider` of a raw
 * message, `%(trailers:only,unfold)` of a recorded commit), never a regular
 * expression over the body: a `Key: value` line inside the body, or above a
 * `git commit -v` scissors line, is not a trailer. A decision trailer's key
 * (`Lesson:`, `Test-deleted:`) is matched exactly, because `git log --grep` is case-sensitive;
 * an identity trailer is judged by any spelling of its key ({@link trailersOf}).
 */
import { execFileSync } from "node:child_process";

/** git at `root`, its stdout as text (`input` on its stdin). */
export function gitText(root: string, args: readonly string[], input?: string): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }) });
}

/** Every trailer of git's parsed lines (`Key: value`, one per line), key and value as written. */
export function trailersOf(parsed: string): ReadonlyArray<Readonly<{ key: string; value: string }>> {
  return parsed.split("\n").flatMap((line) => {
    const colon = line.indexOf(":");
    return colon > 0 ? [{ key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }] : [];
  });
}

/** A literal divider in a commit message can precede its final trailers. */
function parsedMessageTrailers(root: string, message: string): string {
  return gitText(root, ["interpret-trailers", "--parse", "--no-divider"], message);
}

/** Every trailer of a raw commit message, as git parses it. */
export function messageTrailers(root: string, message: string): ReadonlyArray<Readonly<{ key: string; value: string }>> {
  return trailersOf(parsedMessageTrailers(root, message));
}

/** The values of the exact key in Git's parsed trailer lines. */
export function trailerValuesOf(parsed: string, key: string): readonly string[] {
  return trailersOf(parsed).filter((trailer) => trailer.key === key).map((trailer) => trailer.value);
}

/** The values of the exact key among a raw commit message's trailers. */
export function messageTrailerValues(root: string, message: string, key: string): readonly string[] {
  return trailerValuesOf(parsedMessageTrailers(root, message), key);
}
