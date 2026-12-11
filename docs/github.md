---
layout: default
title: "The repository is a run record: how Bridlewise uses GitHub"
description: "How Bridlewise uses GitHub: Actions as checks, Security as custody, Releases as effects, Pages as a logbook, and the other surfaces that make the repository auditable."
permalink: /github/
---

# The repository is a run record

How Bridlewise uses GitHub.

A governed run leaves eight kinds of trace. The public repository is where this project leaves them.

```text
intent → boundary → tool → effect → check → finding → decision → release
```

That sequence is not a metaphor pasted onto a README. It is the same shape the harness records for a single run: what was asked, what was allowed, what executed, what changed, what was checked, what was found, what was decided, and what left the machine. GitHub is the project's flight recorder for the same beats at repository scale.

## The eight beats

| Beat | In a run | On GitHub |
|---|---|---|
| **Intent** | The prompt, project, model, and plan | [README]({{ site.repository_url }}#readme), [roadmap](floor/roadmap.md), [topics]({{ site.repository_url }}) |
| **Boundary** | Provider, policy, project root, confinement | [SECURITY.md]({{ site.repository_url }}/blob/main/SECURITY.md), [CODEOWNERS]({{ site.repository_url }}/blob/main/.github/CODEOWNERS), [branch protection]({{ site.repository_url }}/branches) |
| **Tool** | The registered tool, typed arguments, pre-dispatch gate | [Actions workflows]({{ site.repository_url }}/actions), [CLI]({{ '/cli/' | relative_url }}), lifecycle scripts |
| **Effect** | A file diff, command result, or published artifact | Commits, [Releases]({{ site.product_repository_url | default: site.repository_url }}/releases), [Pages deploy]({{ site.repository_url }}/actions/workflows/pages.yml) |
| **Check** | The check, its before/after, and the delta | [CI]({{ site.repository_url }}/actions/workflows/ci.yml), [CodeQL]({{ site.repository_url }}/actions/workflows/codeql.yml), [secret scan]({{ site.repository_url }}/actions/workflows/secret-scan.yml), [Scorecard]({{ site.repository_url }}/actions/workflows/scorecard.yml) |
| **Finding** | What a check or detector found, with its derivation | [Issues]({{ site.repository_url }}/issues), [Security tab: code scanning and Dependabot]({{ site.repository_url }}/security) |
| **Decision** | Allow, deny, stop, retry or escalate with a reason | [Discussions]({{ site.repository_url }}/discussions), pull requests, [development decision records]({{ site.testing_url | default: site.repository_url }}/tree/main/docs/decisions) |
| **Release** | What leaves the harness, and what the record says about it | [The preview release]({{ site.preview_repository_url | default: site.repository_url }}/releases/tag/v0.0.3-preview), [Citation]({{ site.repository_url }}/blob/main/CITATION.cff), [Pages](index.md) |

## The surfaces, and what they actually prove

| Surface | Live | Proves | Does not prove |
|---|---|---|---|
| **Actions** | [Workflows]({{ site.repository_url }}/actions) | The named jobs, steps and results can be inspected at a commit | That the code is correct, secure, or behaves the same on your host |
| **Security** | [Security tab]({{ site.repository_url }}/security) | The policy, reporting instructions and reports available to your account can be inspected | That findings are closed, or that the code has been audited |
| **Releases** | [Releases]({{ site.product_repository_url | default: site.repository_url }}/releases) | The named assets exist, and `SHA256SUMS` describes them | Authorship, reproducibility, or a signature |
| **Discussions** | [Discussions]({{ site.repository_url }}/discussions) | A public place to ask a question exists | That anyone has answered, or that the answer is correct |
| **Issues** | [Issues]({{ site.repository_url }}/issues) | A finding can be filed with a reproduction, revision, environment, and redacted logs | That every finding is public, or that a filed issue is triaged |
| **Pages** | [The docs site](index.md) | The Jekyll site in `docs/` builds and deploys | That the cockpit runs, or that the deployment is the app |
| **Rulesets** | [Rules]({{ site.repository_url }}/rules) · [Branches]({{ site.repository_url }}/branches) | The effective branch and tag protections can be inspected | That a particular change received independent review |
| **Codespaces** | [Codespaces]({{ '/codespaces/' | relative_url }}) | A devcontainer can install the dependencies and forward the two local ports | Landlock confinement, CI parity, or a governed run |
| **Insights** | [Pulse]({{ site.repository_url }}/pulse) | Repository activity: commits, contributors, traffic, dependency graph | Anything about how the harness behaves during a run |
| **Topics** | [Repository topics]({{ site.repository_url }}) | The project is labeled for discovery: `local-first`, `coding-agents`, `landlock`, and others | That any label is a capability claim |
| **Citation** | [CITATION.cff]({{ site.repository_url }}/blob/main/CITATION.cff) | A citable identity, version, license, and date | Peer review, endorsement, or academic provenance |

## Actions: the check is a receipt

Open the workflow catalog for the [development floor]({{ site.testing_url | default: site.repository_url }}/actions) or the [product repository]({{ site.product_repository_url | default: site.repository_url }}/actions). Each catalog belongs to its own repository. Their jobs and triggers can differ.

Select a workflow to inspect its triggers, jobs and steps, then open a run at the commit you want to check. The [workflow files]({{ site.repository_url }}/tree/main/.github/workflows) hold this repository's configuration. GitHub derives the catalog from those files; this page does not maintain a second inventory.

A successful run records the conclusion GitHub calculated. Open the job and step results to see what actually ran, what was skipped and how each check ended. The conclusion alone does not establish coverage of the failure you care about.

Two details are easy to miss:

- **Configured and required are different.** Inspect the repository's [rules]({{ site.repository_url }}/rules) and [branches]({{ site.repository_url }}/branches) for the effective merge requirements. A workflow appearing in the catalog does not make its result a required check.
- **CodeQL is not a clean bill.** The analysis can succeed while the code-scanning queue holds open alerts. The workflow proves the analyzer ran; the Security tab holds the findings.

## Security: custody, not a certificate

The [Security tab]({{ site.repository_url }}/security) is where the repository keeps its custody surfaces:

- Read the [security policy]({{ site.repository_url }}/blob/main/SECURITY.md) and follow its reporting instructions for vulnerabilities.
- Inspect [code scanning]({{ site.repository_url }}/security/code-scanning) for the findings and dismissal reasons your account can access. A successful analysis does not establish that the queue is empty.
- Inspect [Dependabot alerts]({{ site.repository_url }}/security/dependabot) for dependency advisories and their remediation state. A dependency-review run and the alert queue answer different questions.

Direct code-scanning and Dependabot views can require repository access. The Security tab is the stable public entry point; the alert queues are also inspectable through the authenticated `gh api` commands on the [evidence page]({{ '/evidence/' | relative_url }}#4-the-security-surfaces).

Custody means the surfaces exist and someone can inspect them. It does not mean the contents are clean. The [known issues]({{ '/known-issues/' | relative_url }}) page states the current gaps without turning them into a score.

## Releases: an effect with a receipt

The [v0.0.3-preview release]({{ site.preview_repository_url | default: site.repository_url }}/releases/tag/v0.0.3-preview) is the public effect of the release workflow. It carries:

- `bridlewise-v0.0.3-preview-source.tar.gz` — the tracked source tree;
- `bridlewise-v0.0.3-preview-cockpit.tar.gz` — the built static cockpit;
- `bridlewise-v0.0.3-preview-engine-bundle.js` — the esbuild bundle;
- `bridlewise-v0.0.3-preview-sbom-web.spdx.json` and `...-engine.spdx.json` — SPDX SBOMs;
- `bridlewise-v0.0.3-preview-promotion-receipt.json` — the gate receipt;
- `SHA256SUMS` — checksums for all assets.

The release is a **prerelease**. Its published assets include GitHub build provenance. For the exact checksum and attestation coverage of each historical release, follow [Verify a preview release]({{ '/evidence/' | relative_url }}#5-the-release). OS signing and a reproducible build require separate evidence.

## Rulesets: inspect the effective gate

Open the repository's [rules]({{ site.repository_url }}/rules) and [branches]({{ site.repository_url }}/branches). For the branch or tag you intend to use, inspect the required checks, update requirements, conversation resolution, review requirements and administrator applicability. Some settings require repository access.

Read those settings alongside the [contribution guide]({{ site.repository_url }}/blob/main/CONTRIBUTING.md) and the [development floor]({{ site.testing_url | default: site.repository_url }}). Workflow configuration, repository protection and independent review each provide different evidence. The presence of one does not establish the others.

## Codespaces: a workspace, not a boundary

The snapshot includes a devcontainer built on the Node 24 image, with `build-essential` for the guardian and its process supervisor. See [Open it in a Codespace]({{ '/codespaces/' | relative_url }}) for the workspace walkthrough.

It installs both dependency trees, fixes the config mode, forwards ports `5173` and `5174`, and asks for 2 CPUs, 4 GB of memory, and 32 GB of storage.

That is a useful disposable workspace. It is not a governed run, and it does not reproduce the security boundary. Landlock availability depends on the host kernel and the container's privileges; the guardian fails closed when the kernel path is unavailable. A Codespace is also not CI: the same commands can pass in one and fail in the other.

## The small surfaces

**Discussions** is a question channel. Its categories include Q&A, Ideas, and Show and tell. The first thread is an announcement that asks you to read the limits before the welcome — which is the correct order. A discussion proves someone can ask; it does not prove an answer exists.

**Issues** is the finding channel. The bug template requires a summary, reproduction, expected and actual behavior, revision, environment, and redacted logs, plus three confirmations: you searched, you removed secrets and private data, and you understand there is no support SLA. That is a better finding template than most projects have. Use the current issue list for filed work and its status. An open issue list is a work queue, not a claim that everything is known.

**Pages** is the logbook. The [docs site](index.md) is built from `docs/` by Jekyll and deployed by the Pages workflow. It is a static record, not the cockpit. The [interactive run]({{ '/run/' | relative_url }}) and the [policy lab]({{ '/policy-lab/' | relative_url }}) are illustrations of the record and the governance console; they do not call a model or execute a tool.

**Insights** is GitHub's telemetry about the repository: pulse, contributors, traffic, dependency graph, network, forks. The harness's own telemetry is local and narrower: `harness metrics` prints a measured snapshot, `harness timeline` queries the durable ledger, and `scripts/trace.ts` inspects runs. GitHub cannot see a run.

**Topics** are luggage tags. The repository carries `agpl`, `ai`, `coding-agents`, `developer-tools`, `landlock`, `llm`, `local-first`, `nodejs`, `sqlite`, `svelte`, and `typescript`. They help someone find the project; they do not describe its readiness.

**Citation** is a return address. `CITATION.cff` names the project, version `0.0.3-preview`, license, repository, site, and release date. It makes the work citable. It does not make it peer-reviewed.

## What the record does not show

The repository is a record of what the project did, not a certificate of what it can be trusted with. The missing beats are explicit:

- no independent security audit;
- no OS-signed installer; `v0.0.2-preview` adds GitHub build-provenance attestations and SPDX SBOMs, which are not a substitute for an independent audit;
- no hosted demo or hosted execution;
- no published 4.1 GB test corpus, so the full corpus-backed suite is not reproducible from a fresh clone;
- Linux-only Landlock confinement, with no equivalent on macOS or Windows;
- provider coverage limited to OpenAI-style protocols, with native Anthropic and Gemini adapters unverified;
- no multi-tenant hardening or audited isolation between mutually distrusting users.

Those are not hidden in a footnote. They are on the [known issues]({{ '/known-issues/' | relative_url }}) page, in [Security and limits]({{ '/security/' | relative_url }}), and in the warning at the top of every page.

## A five-minute audit

1. Open this repository's [workflow catalog]({{ site.repository_url }}/actions). Select a workflow and a run at the commit you want to inspect. Read its jobs, steps and conclusions.
2. Open the [Security tab]({{ site.repository_url }}/security). With the required access, inspect code scanning and dependency alerts. Public access alone does not establish their current counts.
3. Open the [release]({{ site.preview_repository_url | default: site.repository_url }}/releases/tag/v0.0.3-preview). Download `SHA256SUMS` and one asset. Verify the checksum.
4. Open [branch protection]({{ site.repository_url }}/branches). See which checks are required and which are advisory.
5. Read [known issues]({{ '/known-issues/' | relative_url }}). Compare it with what the badges imply.

You will know more than a green check tells you. That is the point of a run record.
