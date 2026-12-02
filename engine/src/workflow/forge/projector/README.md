# Projector

GitHub as a pure function of a commit (github-only §9.0): ONE owner computes
the desired GitHub state `D = project(S, L, target?)` from the source commit S,
the ledger commit L and an optional existing Project target admitted by the host, and ONE apply algorithm makes GitHub equal to it —
writing only the difference, re-reading, verifying every git-owned field, and
answering a receipt for the ledger. Every trigger (a land, the hourly
reconcile, `--verify` on demand) runs the same algorithm.

Purity is a KERNEL boundary, not a convention. `project()` runs in a separate
process under the harness's one confinement owner, the guardian
(`src/filesystem/self-protection/confined-run.ts`):
- no file is readable but node's own binary and libraries, and none is writable (Landlock);
- the network is refused: no socket of any family, and no io_uring (seccomp);
- a CPU-time ceiling ends a runaway program by CPU work (RLIMIT_CPU);
- no environment reaches it;
- the program and its input arrive on stdin, and the answer leaves on stdout.

A write, a read of the harness or of `/proc`, or a connect is refused by the kernel (`projection_impure`). The clock is the one impurity no Linux boundary can refuse: `CLOCK_REALTIME` is a vDSO read, and a time namespace offsets only the monotonic and boot clocks. So every projection is computed twice, and two different answers are `projection_nondeterministic`.

What is projected today (no label: every label, the lanes' included, is declared once in `docs/community/labels.json` and applied by `harness forge apply`; an issue carries its lane's label only once it exists, `projection_label_missing` otherwise, never created on the way):
- one milestone per Milestone item: `<id> · <title>`, with its computed state and the reason in the description, closed once shipped;
- one issue per tracker item, Milestones included. A record that names its face (`gh: issue-<n>`, the IssueOps record writer's) ADOPTS that issue instead of opening one: it is trusted because the record at S says so, the reporter's text is kept exactly above the projector's region (found structurally, never by parsing the reporter's text; an edit of that text since adoption holds the region and is reported, never written over), and it closes with the record; a number that names no issue, a pull request, an issue two records name, or an item that also has the projector's own issue is refused typed (`projection_store_adopt_*`), and a record naming a discussion is refused at S (`projection_adopt_unsupported`). Each issue carries:
  - title, type and lane label;
  - its milestone;
  - its sub-issue parent: the item's parent, else its Milestone's issue, so the hierarchy reads milestone → workstream → task;
  - `blocked_by` links;
  - open or closed with its reason (a Milestone's state is computed from its members);
  - a generated block. The marker carrying the item's id and digest comes first, every relative link becomes a permalink at S, and a footer gives the computed roadmap state with its evidence.

- MAIN-RED (not live yet: nothing appends main's runs to the ledger, and the GitHub store has not run against GitHub, #164): one issue per workflow judged on `main` in the ledger, keyed `MAIN-RED/<workflow>` and of type Bug. Its workflow's run is the one at the newest commit on main by ancestry, never the last appended. It is open and pinned while that run failed; its body names every failing test and the open records that own it, or UNOWNED, each through the markup owner's GitHub escape (no code span to break out of, no Markdown or HTML, no `@mention`), and stays under GitHub's 65,536-character body limit with a stable count of the tests it does not show. It closes as completed and unpins once main is green again. The failure-issue workflow stays until MAIN-RED is live.

Every other field of a GitHub object is GitHub-owned and never written.

**Foreign edits (V-27), judged per field.** A field no record holds (`PROJECTOR_OWNED_FIELDS`: an issue's generated block and pin, a milestone's computed description and state) is never a record change: an edit of it on GitHub is re-projected in every mode and never proposed. Each receipt records, for every object, the digest of each git-owned field as projected and observed.
- A field is foreign-edited when its live value differs both from D and from the value the previous receipt recorded for that field.
- A field with no recorded value is simply written. That covers a field newly owned by git and a first run.
- A projected object the previous receipt recorded that is gone from GitHub was deleted there, and that deletion is itself a foreign change.

The audit event `forge.projection.drift` reports each one, and the mode `forge.projection.foreignEdit` handles it:
- `approval` (the default): the edited field (or the deleted object) is not written. A proposal holds only the edited fields' live values, or the deletion.
- `auto`: the value is restored (the object recreated), and an issue gets a notice.
- `manual`: the change is reported only.

One held field never blocks another field or object. A held field keeps its baseline, so it stays foreign until one side meets the other, and the receipt is unverified (`projection_drift`) while anything is held.

## Existing Project membership

The membership commands link selected existing issue faces to an existing Project.
The source tracker record must name its issue through `gh: issue-<number>`.
The optional target adds membership objects to the same confined pure projection;
unadopted records produce no membership. The command selects only the requested
membership objects before calling the shared apply algorithm. It creates no
unrelated issue or milestone and owns no issue text, labels, status, Project field
value, archive flag, visibility or view.

Replace the placeholders below. Run from `engine/` with an already authorized credential. `--target` names a local
branch whose configured upstream is the forge repository and source branch. The
source commit must match that upstream's current native head. The Project's opaque
native ID is explicit operation data; its title and organization come from the
canonical configuration and are checked against the API.

```sh
node src/cli.ts harness forge project membership plan --target <local-source-target> --source <current-upstream-commit> --id <native-project-id> --item <canonical-item-id> --allowance 1 --foreign-edit approval --token-env GH_PROJECT_TOKEN
```

Inspect the returned selected projection, source/target identities, observed-state
digest and `planDigest`. Apply with the same operands plus
`--plan-digest <planDigest>`. The command recomputes the current plan under the
existing per-Project lock. A changed source, configuration, upstream, predecessor
or observed membership requires a current plan. Credentials stay in the existing
in-memory forge client; a successful read does not establish write permission.

The membership reader exhausts active and archived items. An unreadable or partial
connection is unknown rather than evidence of absence. Existing membership is
reused without changing its archive state or manual values. A native add return is
recorded before the shared apply readback verifies both the requested issue and
returned item ID. The output distinguishes logical ensures, add intents, returned
client invocations and observed reuse; it does not infer who created an item.

```sh
node src/cli.ts harness forge project membership inspect --target <local-source-target> --id <native-project-id> --token-env GH_PROJECT_TOKEN
node src/cli.ts harness forge project membership settle --target <local-source-target> --id <native-project-id> --token-env GH_PROJECT_TOKEN
```

An immutable intent precedes the first Project effect. Inspect exposes that intent,
its native observations and genuine results in the repository's existing timeline.
Settle performs a read-only Project observation of a pending attempt. An actual
unverified receipt or typed read failure remains failed; closing that observed
attempt does not claim that the original mutation succeeded. The same pending attempt retains strict native item-ID expectations during settlement.
Historical IDs remain visible in later operations without permanently owning the
provider resource. A separately requested fresh plan judges current logical membership
against the genuine field baseline: approval/manual holds a foreign deletion, while
auto may restore it. A current recreated membership can be verified without adding
another item; the old failed attempt remains failed in history. If local evidence persistence
fails after a native return, the terminal result exposes the sanitized unpersisted
observation and keeps the incomplete intent visible.

## What each file does

- `model.ts` — THE MODEL (pure): D's objects (class, key, git-owned fields), the classes in write order, each field's write phase (create → link → state), the fields GitHub gives a just-created object (`BORN_FIELDS`), the input D is computed from (`ProjectionInput`), the item marker and the lane label.
- `project.ts` — `project(input)` (pure): the milestones and the issues, sorted by class then key, every relative link of an item's body made a permalink at S, the record's own permalink in the footer; `projectText`, the confined program's text-in, text-out entry.
- `confined.ts` — THE CONFINED CALL: `linkProgram` links the declared pure modules into one stdin program. Types are stripped, relative imports are rewritten to `data:` URLs, and an undeclared, bare, built-in or literal-dynamic specifier is refused (`projection_import_refused`). `confinedCall` admits the call in the run registry at once, or borrows the admitted run it is inside (`src/process/instrument-lock.ts` `admitInstrumentRun`, the one memory-bounds owner), so the program is born in that run's cgroup scope under its `MemoryMax` with no swap. It runs the program under the guardian and types its ending (`projection_confinement_refused`, `projection_impure`, `projection_cpu_exhausted`, `projection_memory_exhausted` when the admission owner's release refuses the run as cut at its memory cap, `run_memory_cap_exceeded`, `projection_failed`). `PROJECTION_PROGRAM` is the projection's module set; `ProjectorConfinement` is its harness, keep-out facts, CPU ceiling and run (registry lock and per-run caps), `configuredConfinement` builds it from this checkout's config, and `hostConfinement` is the host's one (the roadmap feed's and the live proving scenarios').
- `projection.ts` — D from two trees: `deterministicCall` (two confined runs that must agree), `roadmapFeedInput` and `computeRoadmapFeed` (the feed's input — the items and decisions at S, S's date, a snapshot of every item's status facts at each first-parent landing that changed an item or a decision, read as written then — and its confined computation),  `projectionInput` (the tracker items read from the source COMMIT through the tracker's one parser, `../../failure-owners.ts`, each lane label refused unless S's `docs/community/labels.json` declares it — read through its owner's `readLabels` from S's tree, `projection_label_undeclared` naming each item, `projection_labels_missing` without the file — and main's health at the ledger commit with each failing test's owners from S's board, `ownersOf`) and `computeProjection` (the confined calls, each marker's digest filled in, D's canonical digest).
- `roadmap-feed.ts` — THE ROADMAP DATA FEED (pure, run confined like the projection, `ROADMAP_FEED_PROGRAM`): `roadmap.json`, `bridlewise-roadmap-feed/v1` (see below).
- `main-runs.ts` — WHAT THE PROJECTOR READS FROM THE LEDGER (L): `main-runs.jsonl`, rows `bridlewise-ledger-main-run/v1` `{ schema, workflow, commit, conclusion, runUrl, failedTests: [{ path, message }] }`, to be appended by the run's judge (not yet: no judge writes it today); `mainHealth` answers each workflow's row at the newest commit on main by ancestry (a re-run of one commit by its last row), accepts only this repository's own Actions run URLs, and refuses a malformed row (`ledger_row_invalid`) or rows on diverging commits (`ledger_rows_diverge`) typed, never skipping one.
- `store.ts` — THE STORE PORT the algorithm reads and writes GitHub through, in the projection's own terms (class, key, git-owned fields); the GitHub store is written on the forge port's client.
- `github-store.ts` — THE GITHUB STORE: `githubProjectionStore(client, { repository, maxPages })`, the store port on the forge port's `ForgeClient`. The repository's label names (case-insensitively, as GitHub names them: an issue's labels are sent as GitHub spells them, and one missing is refused `projection_label_missing`, never created), the milestones and marked issues THE PROJECTOR CREATED (their author is the publisher App's bot, from the App registry; anyone else's, marker or title notwithstanding, is never its own) are read as conditional REST lists, and the relations (sub-issue parent, blocked-by) and the pin through one paginated GraphQL query. Writes use REST (milestones, issues, comments, sub-issues, dependencies) and the pin uses GraphQL. The text above the projector's region (its marker through its end marker, which ends the body) is kept exactly; the region is found structurally, so a marker planted in that text is the text's. A duplicate marker or milestone of its own, an unknown key or field, and a relation longer than a page are refused typed (`projection_store_*`).
- `membership-command.ts` — the configured membership command host: selected-only plan/apply, current upstream/configuration checks, the existing resource lock and explicit read-only settlement.
- `operation-journal.ts` — immutable intents, native observations and actual receipt-or-failure results on the existing receipt authority; a derived membership baseline remains separate from every genuine receipt.
- `apply.ts` — THE ONE APPLY ALGORITHM: foreign edits detected against the previous receipt and handled by mode (`ForeignEditMode`), `planProjection` (the writes that make the live state equal D, in phase, class and key order, and the orphans), `applyProjection` (write within the run's allowance, paced; re-read; verify; the receipt `bridlewise-projection-receipt/v1`), `verifyProjection` and `projectionFailure` (`projection_unverified` before any refusal; a budget refusal is retryable and the next run resumes).

## The roadmap feed (`bridlewise-roadmap-feed/v1`)

A pure function of a commit and its first-parent history, computed confined (twice); `engine/scripts/tooling/roadmap-feed.ts --at <commit>` prints it. No typed date is an input: every time in it is a git LANDING time. Its stable fields:

- `source`, `sourceDate` (S's committer date: the feed's "now"), `states` (the state vocabulary), `totals` (items per state);
- `milestones[]`: `id`, `title`, `order`, `state` and `because` (computed from the members), `members`, `counts` per state, `progress` (shipped over planned members), `criticalPath` (the longest chain of open work through `blocked-by`, the blocker first), `eta` (`done`; `unknown` with `because`; or `band` with `weeks.low`/`weeks.high` — weeks, never a date), `record` (permalink);
- the states: `shipped` (a close PROVEN by linked evidence), `claimed` (a close nothing proves), `in progress`, `planned`, `blocked`, `not planned`;
- `items[]`: `id`, `type`, `title`, `lane`, `milestone`, `parent`, `children`, `blockedBy`, `relates`, `horizon`, `order`, `owner`, `area`, `severity`, `state`, `because`, `landed` (`first`, `shipped`: the landing times at which it appeared and became shipped), `decisions`, `tests` (`path`, `url`), `rfc`, `gh`, `evidence`, `record`;
- `decisions[]`: `id`, `title`, `status`, `progress` (built, partly built, designed, standing, superseded), `carriedBy` (item ids);
- `history[]`: one entry per first-parent landing that moved a state (a landing that changed only a decision record or an evidence manifest included) — `commit`, `date`, `changes[]` (`id`, `from`, `to`; `null` for an item's first appearance or removal): burn-up, the roadmap at any commit and "what changed since" are replays of it;
- `throughput`: `weekly` (work items that became shipped per whole week, by the landing time that made them so, from the first such landing to S), `minimumWeeks`, `enoughHistory`, `windowEnds`.

Every state is computed (`src/workflow/tracker-status.ts`); nothing in the feed is typed by hand.

## Tests

`engine/test/forge/projector.test.ts` proves V-25 (a second run makes zero
writes; a changed record is never taken for a foreign edit), V-27 (a foreign
edit in each class — milestone, issue — handled per mode, judged per
field: a newly owned field written, one held field blocking nothing else, a
deletion proposed, recreated or reported), V-26 (by the kernel: a dynamic-import write, a harness or /proc read,
a connect and a fetch to a live server are refused, the server sees no
connection; the clock and randomness are refused by computing twice; the
link refuses undeclared modules; a CPU spin meets its ceiling; a NODE_OPTIONS
preload never reaches the program; a host without the guardian is a refusal) and V-28 (a field GitHub silently drops is `projection_unverified`),
the phase order, the resumable budget refusal, a refused write, orphans, and
that the input is read from the commit, never the working tree, against the
in-memory store `engine/test/forge/projection-store.ts`. `engine/test/forge/roadmap-feed.test.ts` proves the feed: computed states, progress, the critical path, decisions, the per-landing history, ETA bands that stay `unknown` without enough history, a past item read as written, and one digest per commit.
