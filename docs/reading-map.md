---
layout: default
title: "Choose your own audit"
description: "Five ways into Bridlewise, from ninety seconds to a security review, with what each path should let you conclude."
permalink: /reading-map/
---

{% assign development_repo = site.testing_url | default: site.repository_url %}
{% assign product_repo = site.product_repository_url | default: site.repository_url %}
{% assign preview_repo = site.preview_repository_url | default: site.repository_url %}

# Choose your own audit

Choose a question and follow the links in its section. Each path points to something you can inspect yourself.

| Path | Time | Question |
|---|---|---|
| The shape | 90 seconds | What does a run look like? |
| The claims | 10 minutes | Which claims can I check? |
| The machinery | An afternoon | How does a task reach a tool? |
| The boundary | A security review | What can the system protect? |
| The change | A contribution | Where should I send a change? |

## 90 seconds: the shape

1. Start on [the landing page]({{ '/' | relative_url }}) for the preview warning and an overview of the cockpit.
2. [Explore the interactive example]({{ site.data.guided_demo.path | default: '/run/' | relative_url }}). Follow a tool request and its checks without a model key. {% if site.data.guided_demo.path %}You can also open [the illustrative run timeline]({{ '/run/' | relative_url }}).{% else %}The [product README]({{ product_repo }}#readme) links to the guided replay.{% endif %}
3. Read [Security and limits]({{ '/security/' | relative_url }}) before running Bridlewise on your own machine. The engine reports `harnessReady: false`. Use this unaudited preview only on a disposable copy of nonsensitive code.
4. Open [the preview release]({{ preview_repo }}/releases/tag/v0.0.3-preview) to find the source, cockpit, engine bundle, and checksums. The preview ships without an installer.

The example shows how the cockpit connects a request, an action and its result. Exploring it does not start a live task.

## 10 minutes: the claims

1. Read [the README]({{ site.repository_url }}#readme) for the project’s claims and current limits.
2. Use [the GitHub guide]({{ '/github/' | relative_url }}) to follow a change from its issue through review, checks and release.
3. Choose a check from [the evidence guide]({{ '/evidence/' | relative_url }}) and compare its output with the documented result.
4. Open [recent CI runs]({{ site.repository_url }}/actions/workflows/ci.yml), choose a commit, and inspect the jobs and steps that ran.
5. Visit [the repository’s Security tab]({{ site.repository_url }}/security) for the alerts you have permission to see.
6. Compare those results with [known issues]({{ '/known-issues/' | relative_url }}). A passing check covers the behavior it tested.

## An afternoon: the machinery

1. Trace a request through the cockpit, loopback server, engine and Linux guardian in [Architecture]({{ '/architecture/' | relative_url }}).
2. Follow the [Quickstart]({{ '/quickstart/' | relative_url }}) to create a local account, configure a provider and start a task in a disposable project.
3. Check the [CLI reference]({{ '/cli/' | relative_url }}) for `preflight`, the available `harness` commands and the tools for inspecting the run record.
4. Try [the policy lab]({{ '/policy-lab/' | relative_url }}) to explore an illustrative governance decision. The lab runs no live policy checks.
5. Use [Testing]({{ '/testing/' | relative_url }}) to distinguish the public smoke tests from the larger development suite and its separate corpus.
6. Read [the decision records]({{ development_repo }}/tree/main/docs/decisions) for the reasons behind a rule.

The server claims each run once and records its events. Chat and the cockpit read that record. Tool requests pass through the registry and executor, and the guardian confines filesystem access on Linux.

## A security review: the boundary

1. Read [Security and limits]({{ '/security/' | relative_url }}) for the assets, threat model and limits of each control.
2. Follow [SECURITY.md]({{ site.security_url }}) to report a vulnerability privately.
3. Use [the Security tab]({{ site.repository_url }}/security) to review any CodeQL and Scorecard alerts available to you.
4. Review [Dependabot alerts]({{ site.repository_url }}/security) if you have access to the repository’s dependency findings.
5. Inspect [the Scorecard checks](https://scorecard.dev/viewer/?uri=github.com/{{ site.repository }}) behind the published score.
6. Read [the guardian tests]({{ development_repo }}/tree/main/engine/guardian/tests) to see which Linux Landlock behaviors the suite exercises.

The local user is trusted. The configured provider receives the prompt, and redaction can miss sensitive data. Landlock confines filesystem access on Linux. The local timeline has no external signature or anchor. The assets of `v0.0.2-preview` and `v0.0.3-preview` carry GitHub build-provenance attestations, but the project ships no OS-signed installer and has undergone no independent security audit.

## A contribution: the change

1. Read [CONTRIBUTING.md]({{ development_repo }}/blob/main/CONTRIBUTING.md) for setup, checks, and the evidence a pull request needs.
2. Use [the development floor]({{ development_repo }}) to inspect the larger suites, benchmarks, and decisions.
3. Use [Testing]({{ '/testing/' | relative_url }}) to choose the test that exercises your change and report anything you could not run.
4. Read [Building on the harness]({{ '/extending/' | relative_url }}) before adding a block, tool, provider or MCP server, embedding the engine, or extending quality checks.
5. Cite [the relevant decision]({{ development_repo }}/tree/main/docs/decisions) in the pull request.
6. Use [Issues]({{ development_repo }}/issues) for a reproducible finding and [Discussions]({{ development_repo }}/discussions) for a question.

Send development changes, tests and evidence to the development repository’s `main` branch through a pull request. The [product repository]({{ product_repo }}) publishes the preview from its own `main` branch.

## If you only read one thing

Read [Security and limits]({{ '/security/' | relative_url }}) to decide whether to run the preview on your machine. If its trust assumptions fit your project, [the evidence guide]({{ '/evidence/' | relative_url }}) gives you a first check to run.
