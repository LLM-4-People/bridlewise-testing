# Support

Shared fixtures, assertions, reproduction shims and worker processes for the engine tests. These helpers build test state, exercise failure paths and inspect source contracts.

## What each file does

- `assertions.ts` checks tool content and structured errors, plus timeline event identities and selected fields.
- `authority-graph-fixture.ts` provides authority-graph source, universe and registry fixtures with analyzer and expected-blocker helpers.
- `authority-graph-test-catalog.ts` declares authority-graph test IDs and coverage mappings for legacy families and external probe scenarios.
- `current-slice-projection-fixture.ts` captures declared source and fixture bytes as base64 input for pure slice-projection tests. These ambient reads establish no acquisition or readiness authority.
- `factories.ts` creates parsed performance configs, quality contexts and registered tools, and maps failure labels to `Error` or `undefined`.
- `flake-shim-config-loaded-first.ts` is a reproduction shim for `harness flake reproduce --preload` (FLAKE-REPRO), covering `FLAKY-CONFIG-PLATFORM-WARN-ONCE`. The door pins the caller's shim bytes. The shim loads the candidate engine's configuration from the door-owned working directory before the test runs. Its component regression checks early loading and one shared module instance without another bounds preload. Historical reproduction records retain their original shim digest. A changed shim needs a fresh formal witness.
- `host-requirement.ts` asserts named host requirements through `requireHost` and `requireLinuxHost`. Hermetic tests that need Linux, a built guardian, user systemd or a linked fixture fail when that prerequisite is absent.
- `flake-shim-stall-after-response.ts` injects one 7.5-second event-loop stall after the first complete client response reported by `undici:request:trailers`. The reproduction selects only `tokens accumulate from run usage` with `--only-named`, preserving the original runner identity. This `--preload` shim deterministically recreates the lost reference run and is never imported by tests.
- `flake-shim-hold-requests.ts` makes every HTTP server in the process hold a received JSON-RPC answer for 50 ms, recreating the transport test's late ping answer in case H-1. It is a reproduction shim for `harness flake reproduce --preload` and is never imported by tests.
- `flake-shim-long-task-torn-result.ts` makes a long-task result file read as present and empty while its unit is still active, as reported by `systemctl --user show`. The `harness flake reproduce --preload` shim recreates the gap between file creation and writing behind the runner's `null !== 7` result. A reader waiting for the terminal unit state never reads that gap.
- `flake-shim-routing-rss.ts` makes every resident-set reading 245748169 bytes, a count that passes the bank-routing check digit. The web-runner shim uses `--env NODE_OPTIONS=--import=…` to recreate the resource tick whose `process.rss` value was recorded as `[REDACTED:pii]` (REDACT-NUM).
- `flake-shim-cpu-frequency-scaling.ts` makes `os.cpus()` alternate between 1200 and 3400 MHz, recreating frequency changes between hosted-runner calls (#429, where the hardware fingerprint hashed that speed). It is a registered deterministic shim for `harness flake reproduce --preload` and is never imported by tests.
- `flake-shim-concurrent-owner-sweep.ts` intercepts the first `existsSync` lookup beneath an owned repository-local root with a dead owner. It first creates an ordinary repository-local root in another Node process, sweeping dead `owner-*` roots as another test file can during a full run (`test/verification/recursive-test-inventory.test.ts`). It is a registered deterministic shim for `harness flake reproduce --preload` and is never imported by tests.
- `flake-shim-cpu-past-default.ts` adds 61 seconds of CPU work before S1-B09-HOSTILE-REAL's first `readFileSync`, inside the test's own window. It recreates the hosted run that exceeded the default class's 60-second ceiling (#615). It is a registered deterministic shim for `harness flake reproduce --preload` and is never imported by tests.
- `flake-shim-preempt-after-ready.ts` passes itself through `NODE_OPTIONS` to children spawned with a ready path, then stalls such a child for 500 ms after the ready file is written. It recreates a scripted stdio child preempted before installing its SIGTERM handler (`test/mcp/transport.test.ts`). It is a registered deterministic shim for `harness flake reproduce --preload` and is never imported by tests.
- `foundation-cascade-hostile-worker.test.ts` registers foundation-cascade test families and delegates their execution to the shared catalog.
- `foundation-cascade-test-catalog.ts` defines planned assertions for foundation plan authority, hostile inputs, unavailable generation locks and acyclic dependencies.
- `git-fixtures.ts` creates temporary Git repositories with an initial README commit and a shared test identity.
- `guardian-apply.ts` exports test-only `applySelfProtection` to run a payload under the real guardian with a compiled spec. The product CLI re-exec it replaced has been removed.
- `guardian-build-stamp.ts` copies the guardian's sealed build inputs, including the one spec and every source it names, into another harness root so tests building or placing a guardian binary have the inputs beside it.
- `handoff-continuity-hostile-worker.test.ts` registers handoff-continuity tests with the planned Node runner and the shared domain oracle.
- `handoff-continuity-test-catalog.ts` declares handoff-continuity families, binds their declaration identity to protocol versions, and adapts them to a supplied oracle.
- `handoff-continuity-test-oracles.ts` provides handoff-continuity assertions for candidate structure, assignment and decision identities, binding drift and forged protocol manifests.
- `keep-out-facts.ts` provides `emptyKeepOutFacts()` and `emptyTestKeyHome()` with stated host facts: no host files and the registry of a fresh, empty, test-owned key home. The registry is an explicit dependency of the keep-out list.
- `legacy-core.ts` validates text inputs before delegating session, request and wait operations to the fixture store.
- `legacy-errors.ts` defines typed store and transition failures, including retryable busy-request errors with session and request IDs.
- `legacy-state-boundary.ts` checks legacy state paths, ownership and permissions, then revalidates directory and database identities across opening.
- `legacy-store-worker.ts` runs legacy request submission, waits, answers and completion in a child process, reporting structured results or error codes.
- `legacy-store.ts` stores sessions, requests and user waits in SQLite, with run-token checks when releasing claimed requests.
- `legacy-text-validation.ts` rejects empty or whitespace-only text with `InputError`.
- `loopback-upstream.ts` runs an upstream at 127.0.0.1 for the outbound door's end-to-end requests through `serve`, `address`, `received` and `resolveAs`. `onDoorBodyReader` watches readers from real response bodies for fault injection without replacing bytes. `mockDoorClock` mocks `setTimeout` and closes pooled connections at teardown, because each keep-alive timer belongs to the clock that armed it.
- `matrix.ts` generates the development evaluation matrix from shared seed scenarios and projects.
- `mock-provider.ts` creates scripted provider adapters and Responses wire fixtures with configurable output, usage and failures.
- `module-resolver.test.ts` checks that moved modules resolve by name and absent or ambiguous names are refused.
- `module-resolver.ts` exposes the engine module resolver to the test estate.
- `path-boundary-probe.ts` reports preflight path checks for bind mounts and cross-device tmpfs mounts.
- `planned-node-test-evidence.ts` runs planned suites in isolated source snapshots and checks their receipts against the captured inventory and candidate.
- `planned-node-test-runtime-environments.ts` builds locale and timezone variants with synthetic denied-variable canaries and detects those canaries in output.
- `planned-node-test-source-authority.ts` declares planned-suite source roles and recomputes their byte lengths and hashes without changing the paths.
- `refused-alias-probe.ts` measures whether a bind-mount alias of a refused folder reaches the compiler floor's identity check, inside a private mount namespace.
- `repository-local-temporary-worker.ts` creates an isolated repository-local fixture root, reports whether it exists, and can clean it up or keep its owner alive.
- `repository-local-temporary.ts` creates repository-local fixtures and working copies through `createRepositoryLocalTemporaryDirectory` and `createRepositoryWorkingCopy`. They share one owned root per process, named `owner-<pid>-<start>-<nonce>`. `createOwnedTemporaryDirectory` creates that root. The next creation sweeps roots left by dead owners, and exit removes the live process's root.
- `repository-path-hostile-worker.test.ts` registers repository-path tests with the planned Node runner and their shared domain oracle.
- `repository-path-test-catalog.ts` declares repository-path families, corpus expectations and declaration identity, then adapts each family to a supplied oracle.
- `repository-path-test-oracles.ts` provides repository-path assertions for pinned Unicode and Git sources, hostile path inputs and configured bounds.
- `s1-scenario-shared.ts` builds S1 runtime candidates through the shared working-copy builder, preserving timestamps, and invokes their CLI or preflight.
- `scratch-runtime-config.ts` builds schema-validated agent configs with a scratch provider, model and test profiles.
- `slice-projection-hostile-worker.ts` exercises hostile slice-projection inputs, including forged claims, path violations, duplicate keys and source-byte mismatches.
- `source-scan.ts` parses exported names and import specifiers for prevention tests and distinguishes value imports from type-only references.
- `subprocess-mock.ts` lets unit tests supply canned subprocess results while unhandled commands use the real spawn and exec functions.
- `temp-dir.ts` creates `createTempDir` directories and block-scoped variants inside one owned system temporary root per process, named `bridlewise-engine-test-<pid>-<start>-<nonce>`. Directories are registered for removal after the file's tests. First use sweeps dead owners' roots, and exit removes the live process's root.
- `test-env-helpers.ts` scopes safe-read environment overrides to a callback or test file and restores the previous values.
- `test-git-identity.ts` exports `TEST_GIT_IDENTITY` and `testGitIdentityEnvironment()` as the shared identity for fixture commits in both suites. The web helpers import this same leaf.
- `test-inventory-fixture.ts` builds a canonical Node test entry, inventory and surface scope from the supplied source ID, hash and name.
- `test-key-home.ts` provides `armTestKeyHome()` for the run's private key home. Runners arm it explicitly. Production never selects it by detecting a test.
- `throwaway-repository.ts` provides `markThrowawayRepository()` to mark a fixture in its own `.git/config`, never in a commit. The marker lets a throwaway repository name its own root and this harness's guard. The commit door refuses it in a project, workspace or candidate.
- `timeline.ts` creates labelled timeline recorders with separate ledger databases and an optional recorded-effect sink.
- `websocket-server.ts` runs a WebSocket server over `node:http` upgrade at 127.0.0.1 (RFC 6455). It records handshakes, text messages and client close codes, sends frames and drops connections so the MCP transport exercises the platform WebSocket.

## Where it lives and what consumes it

The folder lives at `engine/test/support/`.
