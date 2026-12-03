/**
 * THE SYSTEM TEMP ROOT — the one preflight both test runners (and the
 * server) run before they start.
 *
 * HEADROOM: the suites create their temporaries under the system temp root.
 * On this machine it is a tmpfs shared with other projects, and it has run out
 * of INODES while bytes were still free (80-87% used for days): a run started
 * there fails files for reasons that have nothing to do with the code, and the
 * failures read like regressions. So a runner states the headroom before it
 * starts, and WARNS loudly (the operator may know better) when either free
 * share is under `ROOT_POLICY.filesystemInfrastructure.temporaryRootMinimumFreeFraction`.
 *
 * PLACE: a temp root inside the safety floor, or a relative one, is REFUSED
 * ({@link temporaryRootKeepOutRefusal}): every temporary the harness made
 * there would be refused or land somewhere else.
 */
import { closeSync, constants, lstatSync, openSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { SecurityError } from "../kernel/errors.ts";
import { ROOT_POLICY } from "../kernel/root-policy.ts";
import { engineRoot } from "../kernel/engine-root.ts";
import { PRODUCT_NAME } from "../kernel/product-identity.ts";
import { identityOverlapIndex, openContainedFolder, resolveLocation, sameLocation, type ContainedFolder, type ResolvedAbsolutePath } from "./path-identity.ts";
import { createOwnedTemporaryDirectory, PRIVATE_STATE_FILE_MODE, privateStateDirectoryRefusal, sweepAbandonedTemporaries } from "./private-state.ts";
import { floorKeepOutVerdict } from "./self-protection/keep-out.ts";
import { configuredTemporaryDirectories, userCacheFolder } from "./user-folders.ts";
import { sqliteCompanionPaths } from "./database-files.ts";
import { hasSecondName } from "./link-containment.ts";

export type TemporaryRootHeadroom = Readonly<{
  root: string;
  freeBytesFraction: number;
  freeInodesFraction: number;
  /** Either share under the policy's minimum. */
  low: boolean;
}>;

/** The temp root's free bytes and inodes as shares of its size, or `undefined` when the filesystem cannot say. */
export function temporaryRootHeadroom(root: string = tmpdir()): TemporaryRootHeadroom | undefined {
  const stats = statfsSync(root);
  if (stats.blocks <= 0 || stats.files <= 0) return undefined;
  const freeBytesFraction = stats.bavail / stats.blocks;
  const freeInodesFraction = stats.ffree / stats.files;
  const minimum = ROOT_POLICY.filesystemInfrastructure.temporaryRootMinimumFreeFraction;
  return Object.freeze({ root, freeBytesFraction, freeInodesFraction, low: freeBytesFraction < minimum || freeInodesFraction < minimum });
}

/** One line for a runner to print: the headroom, and a warning when it is low. */
export function temporaryRootPreflightLine(runner: string, headroom: TemporaryRootHeadroom | undefined): string {
  if (headroom === undefined) return `[${runner}] the temp root's headroom is unknown (the filesystem reports no size)`;
  const percent = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`;
  const facts = `${headroom.root}: ${percent(headroom.freeBytesFraction)} of bytes and ${percent(headroom.freeInodesFraction)} of inodes free`;
  return headroom.low
    ? `[${runner}] WARNING — the temp root is nearly full (${facts}); tests that create temporaries may fail for this reason alone — free space (df -h, df -i) before trusting a red`
    : `[${runner}] temp root ${facts}`;
}

/**
 * A TEMP ROOT INSIDE THE SAFETY FLOOR IS REFUSED (TMPDIR-KEEPOUT-001). The
 * harness keeps its confined commands, key homes and stores out of every
 * floor entry (`~/.local/state/<product>-*` holds other checkouts and
 * backups; a home's credential stores; the harness's own code), so under a
 * temp root there it refuses its OWN temporary files, and the failures read
 * like regressions (A2b's run under `~/.local/state/bridlewise-tmp/`). A
 * runner and the server refuse to start there instead: the sentence names
 * the entry and the fix, or `undefined` when the temp root is clear.
 * `harnessRoot` is the checkout's engine (the folder of its config).
 */
export function temporaryRootKeepOutRefusal(harnessRoot: string, root: string = tmpdir()): string | undefined {
  // A relative TMPDIR names a different folder in every working directory (a
  // test that changes directory writes elsewhere); refused in the same one line.
  if (!isAbsolute(root)) {
    return `the temp root ${root} is a relative path, a different folder in every working directory; ` +
      `set TMPDIR to an absolute private folder outside the floor (e.g. ~/.cache/bridlewise-tmp/<task>, mode 0700)`;
  }
  const verdict = floorKeepOutVerdict(harnessRoot, root);
  if (verdict === undefined) return undefined;
  const entry = `${verdict.entry.path}${verdict.entry.prefix ? "*" : ""}`;
  return `the temp root ${root} ${verdict.relation === "under" ? "lies inside" : "holds"} the safety floor's keep-out entry ${entry}, ` +
    `where the harness refuses its own temporary files; set TMPDIR to a private folder outside the floor (e.g. ~/.cache/bridlewise-tmp/<task>, mode 0700)`;
}

/** Public host temporary locations cannot hold sensitive scratch, even in a private child or through an alias. */
const PUBLIC_TEMPORARY_ROOTS = Object.freeze(["/tmp", "/var/tmp"]);

/** Pure location judgment, shared by explicit storage and temporary-root selection before any creation. */
function privateStateRootLocation(harnessRoot: string, root: string): ResolvedAbsolutePath {
  const floorRefusal = temporaryRootKeepOutRefusal(harnessRoot, root);
  if (floorRefusal !== undefined) throw new SecurityError(floorRefusal, "temporary_root_kept_out");
  const location = resolveLocation(root, "the private temporary root");
  const overlap = identityOverlapIndex();
  if (PUBLIC_TEMPORARY_ROOTS.some((publicRoot) => overlap.atOrUnder(location, resolveLocation(publicRoot)))) {
    throw new SecurityError("Sensitive temporary state cannot be stored in the host's public temporary folders. Set TMPDIR to a private folder outside them and the safety floor.", "temporary_root_public");
  }
  return location;
}

/** Open a lifetime-neutral private directory. Creating it never arms temporary cleanup. */
export function openPrivateStateRoot(harnessRoot: string, root: string, create: boolean = false): ContainedFolder {
  privateStateRootLocation(harnessRoot, root);
  const absolute = resolve(root);
  const anchor = parse(absolute).root;
  const folder = openContainedFolder(resolveLocation(anchor), relative(anchor, absolute).split(sep).filter(Boolean), create, { privateState: true });
  if (folder === undefined) throw new SecurityError("The private temporary root does not exist. Create a private folder and set TMPDIR to it.", "temporary_root_missing");
  try {
    const reason = privateStateDirectoryRefusal(statSync(folder.path), process.getuid?.());
    if (reason !== undefined) {
      throw new SecurityError("The temporary root must be a real private directory owned by this user. Set TMPDIR to such a folder outside the safety floor.", "temporary_root_unsafe", { reason });
    }
    return folder;
  } catch (error) {
    folder.close();
    throw error;
  }
}

/** Open the configured sensitive-temp parent without creating anything. */
export function openPrivateTemporaryRoot(harnessRoot: string, root: string): ContainedFolder {
  return openPrivateStateRoot(harnessRoot, root);
}

/**
 * One effective private scratch parent. Explicit aliases must agree; an unset
 * environment uses the existing user-cache owner, with the same admission.
 * The stable parent survives a launcher exiting; only its owned children expire.
 */
export function resolvePrivateTemporaryRoot(harnessRoot: string): ResolvedAbsolutePath {
  const configured = configuredTemporaryDirectories();
  const roots = configured.length === 0 ? [join(userCacheFolder(), `${PRODUCT_NAME}-tmp`)] : configured;
  const locations = roots.map((root) => privateStateRootLocation(harnessRoot, root));
  if (locations.some((location) => !sameLocation(location, locations[0]!))) {
    throw new SecurityError("TMPDIR, TMP and TEMP must name the same private temporary root.", "temporary_root_conflicting_aliases");
  }
  const folder = openPrivateStateRoot(harnessRoot, roots[0]!, true);
  try { return resolveLocation(folder.path); } finally { folder.close(); }
}

/** Sensitive ephemeral data uses the existing owned-child lifetime beneath the admitted parent. */
export function createPrivateTemporaryDirectory(prefix: string): string {
  const harness = engineRoot();
  const parent = openPrivateStateRoot(harness, resolvePrivateTemporaryRoot(harness));
  try { return createOwnedTemporaryDirectory(parent, prefix); } finally { parent.close(); }
}

/** Admit a persistent directory without registering it for temporary reclamation. */
export function admitPrivateStorageDirectory(path: string): ResolvedAbsolutePath {
  const folder = openPrivateStateRoot(engineRoot(), path, true);
  try { return resolveLocation(folder.path); } finally { folder.close(); }
}

/**
 * Check the parent and leaf immediately before a storage operation. Absence
 * stays absence unless a caller opening a database requests private creation.
 * No link/hardlink may expose another file; no existing permissions are repaired.
 * This does not claim protection against another process of the same uid
 * replacing a namespace after admission.
 */
export function admitPrivateStorageFile(path: string, create: boolean = false): ResolvedAbsolutePath {
  privateStateRootLocation(engineRoot(), path);
  const folder = openPrivateStateRoot(engineRoot(), dirname(path), true);
  try {
    const child = join(folder.path, basename(path));
    if (create && lstatSync(child, { throwIfNoEntry: false }) === undefined) {
      try {
        const fd = openSync(child, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_STATE_FILE_MODE);
        closeSync(fd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (stat !== undefined && (!stat.isFile() || hasSecondName(stat.nlink) || (stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid()))) {
      throw new SecurityError("Private storage must be a private regular file with one link, owned by this user.", "private_storage_file_unsafe");
    }
    return resolveLocation(child);
  } finally { folder.close(); }
}

/** Admit a SQLite family, optionally creating its private main file. SQLite creates its own companions. */
export function admitPrivateStorageDatabase(path: string, create: boolean = true): ResolvedAbsolutePath {
  const main = admitPrivateStorageFile(path);
  for (const companion of sqliteCompanionPaths(main)) admitPrivateStorageFile(companion);
  return create ? admitPrivateStorageFile(main, true) : main;
}

/** Read-only preflight for a caller that will create sensitive temporary state later. TMPDIR is its existing operator setting. */
export function admitPrivateTemporaryRoot(harnessRoot: string, root: string = tmpdir()): ResolvedAbsolutePath {
  const folder = openPrivateTemporaryRoot(harnessRoot, root);
  try { return resolveLocation(folder.path); } finally { folder.close(); }
}

/**
 * WHAT A RUN LEFT IN ITS TEMP ROOT, removed when it ends: every abandoned,
 * nonretained owned temporary (`private-state.ts` naming, any prefix) whose owner is dead. A
 * test worker ended by a signal runs no exit hook, so its owned folders (a
 * confined spawn's spec folder, a process's fixture root) would otherwise wait
 * for the next creation under the same prefix. A concurrent run's folders are
 * kept: their owners are alive. Both runners call it when their run ends.
 */
export function sweepEndedRunTemporaries(runner: string, root: string = tmpdir()): string {
  const removed = sweepAbandonedTemporaries(root);
  return `[${runner}] removed ${String(removed.length)} temporary folder(s) left by ended processes in ${root}`;
}
