---
layout: default
title: Run Bridlewise in a codespace
description: Open the public preview in GitHub Codespaces, start the cockpit, and run the public checks. You can also explore a recorded task in your browser.
permalink: /codespaces/
page_class: article
---

# Run Bridlewise in a codespace

To see what Bridlewise does before you set up a workspace, [explore the demo]({{ site.data.guided_demo.path | default: '/run/' | relative_url }}). You can follow an example task in your browser without a model key.

[Open the public preview in GitHub Codespaces](https://codespaces.new/{{ site.product_repository }}?quickstart=1). Sign in to GitHub to create a codespace for the product repository’s default branch or resume a matching one.

## What the container sets up

The Linux workspace includes Node.js and the C build tools for the guardian. Setup installs the dependencies from both lockfiles, restricts the engine configuration file to its owner, and installs the Svelte, ESLint, and Prettier editor extensions. It forwards port `5173` for the cockpit and port `5174` for the loopback API. Keep both ports private.

## First commands

In the codespace terminal, check which capabilities are available, start the cockpit and API, and run the public tests:

```bash
./bin/bridlewise.mjs preflight
node scripts/sd.mjs start
npm run test:public
```

Open port `5173` in the **Ports** panel to view the cockpit. If preflight reports a refusal, read the reason it gives. The [run record]({{ '/run/' | relative_url }}) shows how Bridlewise records tool calls. The [policy lab]({{ '/policy-lab/' | relative_url }}) lets you explore when it permits or refuses one.

The public tests run without the development corpus or a model key. To send a live prompt, follow the [local quickstart]({{ '/quickstart/' | relative_url }}) and connect your own model provider. The provider receives your prompt and the project context you send. Use a disposable copy of code you can share with that provider.

## Stop or delete the workspace

Run `node scripts/sd.mjs stop` to stop the cockpit and API. To stop using compute, stop the codespace from [your codespaces](https://github.com/codespaces). GitHub counts storage while the codespace exists, including when it is stopped. Save any files or run records you want to keep before deleting it. Usage counts toward the account that pays for the codespace. See [GitHub Codespaces billing](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces).

If the guardian fails to build, follow the [quickstart on a Linux host]({{ '/quickstart/' | relative_url }}) and include the exact error when reporting the issue.
