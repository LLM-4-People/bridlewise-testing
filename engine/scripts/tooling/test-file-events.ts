import { isAbsolute, relative, resolve } from "node:path";
import { tap, type TestEvent } from "node:test/reporters";
import { engineRoot } from "../../src/kernel/engine-root.ts";
import { canonicalJson } from "../../src/kernel/integrity.ts";

type TestEvents = Parameters<typeof tap>[0];

/** A test file's inventory identity: its path relative to the engine root. */
export function sourceIdForFile(root: string, file: string): string | undefined {
  const sourceId = isAbsolute(file)
    ? relative(resolve(root), resolve(file)).replaceAll("\\", "/")
    : file.replaceAll("\\", "/");
  if (sourceId === "" || sourceId === ".." || sourceId.startsWith("../") || sourceId.startsWith("/")) {
    return undefined;
  }
  return sourceId;
}

/** Node also supplies names for individual cases. Only its selected file wrapper identifies a file event. */
export function fileWrapperSourceId(
  data: Readonly<{ file?: string; name?: string }>,
  root: string,
  selected: Pick<ReadonlySet<string>, "has">,
): string | undefined {
  if (!data.file || !data.name) return undefined;
  const id = sourceIdForFile(root, data.file);
  return id !== undefined && selected.has(id) && (data.name === data.file || data.name === id) ? id : undefined;
}

/**
 * Pass Node's original events to TAP. At file boundaries, include a compact
 * snapshot in the normal gate log. Positions refer to the door's sorted file
 * arguments. A file with no observed dequeue has not been seen to start.
 * An active position has a dequeue without an observed completion; this
 * evidence cannot attribute a timeout to any particular file.
 */
export async function* observeFiles(events: TestEvents, files: readonly string[], root: string): TestEvents {
  const positions = new Map<string, number | null>();
  const unknown = new Set<number>();
  for (const [index, file] of files.entries()) {
    const id = sourceIdForFile(root, file);
    if (id === undefined) {
      unknown.add(index);
      continue;
    }
    const prior = positions.get(id);
    if (prior === undefined) positions.set(id, index);
    else {
      // Two distinct spellings can normalize to one inventory ID.
      if (prior !== null) unknown.add(prior);
      unknown.add(index);
      positions.set(id, null);
    }
  }
  const observed = new Set<number>();
  const active = new Set<number>();
  const completed = new Set<number>();
  const snapshot = (): TestEvent => ({
    type: "test:diagnostic",
    data: {
      nesting: 0, level: "info",
      message: `guard-file-progress ${canonicalJson({ selected: files.length, observed: observed.size, completed: completed.size, active: [...active], unknown: [...unknown] })}`,
    },
  });
  yield snapshot();
  for await (const event of events) {
    // Node labels child-process case events with entryFile, including a
    // top-level case named after its own file. A file wrapper has no entryFile.
    if ((event.type === "test:dequeue" || event.type === "test:complete") && event.data.nesting === 0 && !("entryFile" in event.data)) {
      const id = fileWrapperSourceId(event.data, root, positions);
      const index = id === undefined ? undefined : positions.get(id);
      if (index !== undefined && index !== null && !unknown.has(index)) {
        if (event.type === "test:dequeue" && !observed.has(index)) {
          observed.add(index);
          active.add(index);
        } else if (event.type === "test:complete" && active.delete(index)) {
          completed.add(index);
        } else {
          // Duplicate or missing transitions cannot identify a unique file lifetime.
          active.delete(index);
          completed.delete(index);
          unknown.add(index);
        }
        yield snapshot();
      }
    }
    yield event;
  }
}

export default async function* guardFileProgress(events: TestEvents): ReturnType<typeof tap> {
  yield* tap(observeFiles(events, process.argv.slice(1), engineRoot()));
}
