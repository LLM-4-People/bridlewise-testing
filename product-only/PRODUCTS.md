# Products and surfaces

Bridlewise is a local development harness. The product tree contains the web interface, loopback server, engine, and supporting tools. It is an experimental developer preview. Start with the product README for installation and the [security policy][repo:blob/main/SECURITY.md] before choosing a repository or credentials for a trial.

| Component | Location in the product | Purpose |
|---|---|---|
| Cockpit | `src/cockpit/` | Svelte interface for runs, changes, settings, and recorded events. |
| Client data and state | `src/data/`, `src/state/` | Connects the interface to the local server and holds reactive application state. |
| Server | `server/` | Local HTTP and event streams, authentication, sessions, and tool dispatch. |
| Engine | `engine/` | Agents, providers, editing, memory, and verification. The [engine guide][repo:blob/main/engine/README.md] describes its components. |
| Guardian | `engine/guardian/` | Native Linux supervisor for running a process under a Landlock ruleset. |
| Shared contracts | `shared/` | Request schemas, routes, and types shared by client and server. |
| Local lifecycle | `scripts/sd.mjs` | Starts, stops, restarts, and reports the status of the local development services. |
| Static shell | `public/` | Web app manifest, service worker, and icons. |

## Development and documentation

The [development branch][repo:tree/main] holds the test suites, benchmarks, design records, and contribution tools. Its [promotion profile][repo:blob/main/promotion/main-to-product.json] selects the files for the product branch. The [quickstart][site:quickstart/] explains local setup. The [roadmap][site:floor/roadmap/] tracks work in progress.

## Earlier previews

The [preview releases][preview:releases] retain their original tags, downloadable assets, and checksums. For the recorded guided demo, the [source pin][preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/docs/_data/guided_demo.json] identifies the producer commit and the repository name it recorded. The [Pages build][preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/actions/build-docs/action.yml] shows how that replay was built and verified. The [repository coordinates][preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/repository-coordinates.json] record which development repository and shared workflow revision the preview used.

<!-- BEGIN GENERATED: repository links, from the repository identity (harness sync; engine/src/workflow/forge/repository-identity.ts) -->
[preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/actions/build-docs/action.yml]: https://github.com/LLM-4-People/bridlewise/blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/actions/build-docs/action.yml
[preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/repository-coordinates.json]: https://github.com/LLM-4-People/bridlewise/blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/.github/repository-coordinates.json
[preview:blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/docs/_data/guided_demo.json]: https://github.com/LLM-4-People/bridlewise/blob/500bd7bf5daa6a3766fb9b09bdbbded4269885e5/docs/_data/guided_demo.json
[preview:releases]: https://github.com/LLM-4-People/bridlewise/releases
[repo:blob/main/SECURITY.md]: https://github.com/LLM-4-People/bridlewise-testing/blob/main/SECURITY.md
[repo:blob/main/engine/README.md]: https://github.com/LLM-4-People/bridlewise-testing/blob/main/engine/README.md
[repo:blob/main/promotion/main-to-product.json]: https://github.com/LLM-4-People/bridlewise-testing/blob/main/promotion/main-to-product.json
[repo:tree/main]: https://github.com/LLM-4-People/bridlewise-testing/tree/main
[site:floor/roadmap/]: https://bridlewise.llm4people.dev/floor/roadmap/
[site:quickstart/]: https://bridlewise.llm4people.dev/quickstart/
<!-- END GENERATED: repository links -->
