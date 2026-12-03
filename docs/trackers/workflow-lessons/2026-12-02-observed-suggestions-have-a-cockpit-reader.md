---
id: L-2026-12-02-observed-suggestions-have-a-cockpit-reader
date: 2026-12-02
source: observability product path from the existing Instruments suggestion count
kind: tooling
status: acted
acted_in: [shared/wire-types.ts, server/observability/self-improving.ts, server/routes/metrics.ts, src/client.ts, src/cockpit/rooms/ImprovementSuggestions.svelte, src/cockpit/rooms/InstrumentCell.svelte, src/cockpit/rooms/InstrumentsRoom.svelte, src/cockpit/rooms/README.md, playwright.suggestions.config.ts, tests/cockpit/improvement-suggestions.test.ts, tests/cockpit/instruments-room.test.ts, tests/cockpit/improvement-suggestions.spec.ts, tests/cockpit/e2e/improvement-suggestions-server.ts, tests/cockpit/README.md, tests/cockpit/e2e/README.md]
---

## Observation

The authenticated metrics endpoint already computes bounded suggestions from recorded calls. Instruments exposes its count, but its generic pin and ask controls cannot reveal the observation or recommendation. A count alone does not make that analysis usable.

## Lesson

Connect an existing analysis to the place that exposes its signal. Read it on demand through the normal authenticated client, state the actual server-wide scope, and keep empty, refused and failed answers distinct. Do not create another analyzer or turn advice into automatic action.

## Change

The existing suggestion cell offers Read suggestions. An inline detail shows the analyzer's actual signal, severity and suggested investigation, with explicit refresh and close. The server and client share one wire shape. Closing the detail, hiding its room, changing account or planting a past view invalidates its result; the broker retains its request bound. Escape uses the existing shell dismissal stack and explicit close restores focus only while that account and room remain current.

## Verification

The corrected four-file focused run passed 81 tests, including account changes, past view, hidden-room focus, empty results, refused reads and failed refreshes. Source organization, naming and shared-contract checks passed another 74 tests. Complete client, server, template and test type checks passed with zero Svelte warnings. Independent source review covered the UI, wire shape, request lifecycle, privacy and fixture setup.

The real browser case passed through the existing instrument with one worker and zero retries. Five benign local file reads went through the actual tool executor and canonical recorder in the API process: three succeeded and two reported ordinary missing files. The authenticated UI displayed the analyzer's actual 40.0% error rate (2/5), its explanation and recommendation. Desktop keyboard entry and the phone's Rooms → Instruments entry both reached Read suggestions. Native Enter activated it; Escape closed the detail and restored focus. Both 1280px and 390px layouts had no horizontal overflow. Exactly two explicit openings made two detail requests, with no page errors.

This is production-bundle functional proof. The ordinary build ran before Playwright marked the checkout under test; read-only preview used the same configured ports and API proxy. Generated sourcemaps exactly matched all four current frontend source files. The runner owned fresh test databases, retained no auth payloads, and saved only bounded status diagnostics and detail screenshots.

Earlier outcomes remain separate: the first focused run found the account-switch remount; an initial browser selected a room before the coordinated Switch landing; later attempts retained a shared packed-ref freshness refusal, reveal/readiness failures, and a correctly refused attempt to run a write-mode build after test marking. Corrected preparation preserves those refusals and the existing limits. The successful preview does not clear cold development-server behavior or establish global suite runtime, ordinary native qualification, Ready or protected landing. Those delivery stages remain separate.
