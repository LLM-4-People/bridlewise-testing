# Bridlewise — the product

> [!WARNING]
> **Bridlewise is an experimental developer preview. It is not production-ready, and it is not safe for sensitive code.**
> There has been no security audit. Run it on a disposable copy of a repository, with credentials you can revoke. Read [SECURITY.md][preview:blob/main/SECURITY.md] first.

Explore a synthetic coding run in the [interactive demo][site:run/]. To work on your own files, [install Bridlewise locally][site:quickstart/] and start with a disposable copy.

## Get the public preview

Open the [public preview repository][preview:] and choose **Code**. Copy its HTTPS URL and use it with `git clone` to check out the default branch.

To use a published build, download all the assets for one tag from [preview releases][preview:releases] into an empty directory. Check the payloads against the published checksums there.

```bash
sha256sum --check --strict SHA256SUMS
```

GitHub build attestations were verified for all published files in `v0.0.2-preview` and `v0.0.3-preview`. The published checksums for `v0.0.1-preview` verified, and GitHub returned no attestations for its four files. The [release verification guide][site:evidence/#5-the-release] explains how to check an asset's provenance.

## How the product branch is built

The [development repository][repo:] declares `product` as the target of its [promotion profile for `main`][repo:blob/main/promotion/main-to-product.json]. A generated projection commit identifies its source in the `Projected-From:` trailer and names that source as its second parent. From a development checkout, run `node engine/src/cli.ts harness promote plan --source <commit>` to recompute the projection.

This README comes from the profile's `product-only/` overlay. Send changes to the development repository's `main` branch. The [project site][site:] has the documentation and roadmap.

## Run it

Requirements: Node.js 24 (see `.nvmrc`), npm, and Linux for the Landlock confinement path.

```bash
make install
make dev        # the API server and the cockpit; open http://127.0.0.1:5173
make stop
```

The [quickstart][site:quickstart/] covers the first account, adding a model provider, a project, and the fixture mode that runs the interface without a model. `./bin/bridlewise.mjs --help` lists the CLI.

## License

GNU Affero General Public License v3.0: see [LICENSE][preview:blob/main/LICENSE], [NOTICE][preview:blob/main/NOTICE] and [THIRD_PARTY_NOTICES.md][preview:blob/main/THIRD_PARTY_NOTICES.md].

<!-- BEGIN GENERATED: repository links, from the repository identity (harness sync; engine/src/workflow/forge/repository-identity.ts) -->
[preview:]: https://github.com/LLM-4-People/bridlewise
[preview:blob/main/LICENSE]: https://github.com/LLM-4-People/bridlewise/blob/main/LICENSE
[preview:blob/main/NOTICE]: https://github.com/LLM-4-People/bridlewise/blob/main/NOTICE
[preview:blob/main/SECURITY.md]: https://github.com/LLM-4-People/bridlewise/blob/main/SECURITY.md
[preview:blob/main/THIRD_PARTY_NOTICES.md]: https://github.com/LLM-4-People/bridlewise/blob/main/THIRD_PARTY_NOTICES.md
[preview:releases]: https://github.com/LLM-4-People/bridlewise/releases
[repo:]: https://github.com/LLM-4-People/bridlewise-testing
[repo:blob/main/promotion/main-to-product.json]: https://github.com/LLM-4-People/bridlewise-testing/blob/main/promotion/main-to-product.json
[site:]: https://bridlewise.llm4people.dev/
[site:evidence/#5-the-release]: https://bridlewise.llm4people.dev/evidence/#5-the-release
[site:quickstart/]: https://bridlewise.llm4people.dev/quickstart/
[site:run/]: https://bridlewise.llm4people.dev/run/
<!-- END GENERATED: repository links -->
