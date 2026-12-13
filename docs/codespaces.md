---
layout: default
title: Run your own prompt in a private Codespace
description: Connect your model provider inside a personal GitHub Codespace, choose a disposable code folder, and follow the recorded run in the cockpit.
permalink: /codespaces/
page_class: article
---

<p class="eyebrow">GitHub-native workspace</p>

# Run your own prompt against code

Bring a model provider you can use and a small code sample you can share with
it. GitHub hosts your personal development workspace. Bridlewise runs inside
that workspace and sends the prompt and selected context to your provider.
GitHub and the provider may charge for use.

[Open the Bridlewise workspace on GitHub](https://codespaces.new/{{ site.repository }}?quickstart=1)

GitHub can offer to resume an existing Codespace. For a disposable session,
choose a new one on the default branch. Keep forwarded ports **Private** in
the **Ports** panel. Open the cockpit on port **5173** when the command below
has started it.

## Choose what the model can read

In the Codespace terminal, run this from the Bridlewise checkout. It creates
a fresh folder in your home directory, writes one sample file and offers
only that folder for project selection.

```bash
sample_dir="$(mktemp -d "$HOME/bridlewise-sample.XXXXXX")" &&
printf '%s\n' 'export const greeting = "Hello from my workspace";' > "$sample_dir/greeting.js" &&
HARNESS_WEB_ALLOWED_ROOTS="$sample_dir" node scripts/sd.mjs start
```

To try your own code, put a disposable copy in that sample folder before
sending the prompt. Keep the Bridlewise checkout itself separate from the
project you select.

## Send a live prompt

1. In the forwarded cockpit, choose **Create account** on first use. The first
   account administers this workspace.
2. Open **Settings → Model providers**. Add your provider’s name, API address,
   key and model ID. Save it and choose the model under **Default for new
   conversations**. Enter the key only in the private cockpit. Your provider
   receives requests from the workspace server.
3. Open **Switch** using the project name at the top of the cockpit. Choose
   **+ New → New project**, then choose the sample folder. Its first
   conversation opens automatically.
4. In **Chat**, send **Read greeting.js and explain the exported greeting.**
   Follow the conversation as the reply arrives. A file-read tool call, when
   the model makes one, appears in the run record. You can use **Cancel** to
   stop an active run.

If startup refuses a capability, run `./bin/bridlewise.mjs preflight` in the
Codespace terminal and read the named refusal. If the model refuses to start,
check the saved provider, model ID and project selection in the cockpit.
Read [Run record]({{ '/run/' | relative_url }}) for what the cockpit records,
and [Policy lab]({{ '/policy-lab/' | relative_url }}) for the governance posture
the demo illustrates.

## Cost and lifecycle

Run `node scripts/sd.mjs stop` to stop the cockpit and API. Keep anything
you want to retain before deleting the disposable Codespace from GitHub’s
**Your codespaces** page. Deleting it removes the workspace and its local
run records. You can check port visibility in [GitHub’s forwarding guide](https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace).

If the container cannot build the guardian on your architecture, use the
[quickstart]({{ '/quickstart/' | relative_url }}) on a Linux host and open an
issue with the exact failure. A dev container that hides a broken native build
would be worse than no dev container.
