/** Private, generated test inputs for the synthetic scope boundary. */
import { join, resolve } from "node:path";

import { identityOverlapIndex, resolveLocation } from "../../../src/filesystem/path-identity.ts";
import { admitPrivateHome, privateHomeSetting } from "../../../src/filesystem/private-home.ts";
import { createOwnedTemporaryDirectory, ownedTemporaryName } from "../../../src/filesystem/private-state.ts";
import { temporaryRootKeepOutRefusal } from "../../../src/filesystem/temporary-root.ts";
import { PRODUCT_NAME } from "../../../src/kernel/product-identity.ts";
import { ROOT_POLICY } from "../../../src/kernel/root-policy.ts";
import { ScopeGuardError, validateAbsoluteScopePath } from "./scope-guard.ts";

const engineRoot = resolve(import.meta.dirname, "../../..");
const fixtureHome = {
  policy: {
    ...ROOT_POLICY.filesystemInfrastructure.userCacheHome,
    environmentVariable: `${PRODUCT_NAME.toUpperCase()}_SYNTHETIC_FIXTURE_ROOT`,
    relative: `${PRODUCT_NAME}/synthetic-scope-fixtures`,
  },
  what: "synthetic scope fixture directory",
  code: "scope_fixture_home",
};

/** Allocate an owned, empty sandbox under a scope-admissible private home, independent of the runner's TMPDIR. */
export function createSyntheticFixtureDirectory(parent = privateHomeSetting(fixtureHome).location): string {
  validateAbsoluteScopePath(parent);
  const actual = resolveLocation(parent, fixtureHome.what);
  if (actual !== parent) throw new ScopeGuardError("scope_ambiguous");
  const identity = identityOverlapIndex();
  if ([resolve(engineRoot, ".."), "/tmp"].some((place) => identity.overlaps(actual, resolveLocation(place))) ||
      temporaryRootKeepOutRefusal(engineRoot, actual) !== undefined) {
    throw new ScopeGuardError("scope_outside_sandbox");
  }
  // The ownership suffix has the same length for each allocation by this process. Check the
  // complete sandbox spelling before the private-home owner creates any missing parent.
  const prefix = "synthetic-";
  validateAbsoluteScopePath(join(actual, ownedTemporaryName(prefix)));
  const directory = admitPrivateHome(fixtureHome, actual, []);
  return createOwnedTemporaryDirectory(directory, prefix);
}
