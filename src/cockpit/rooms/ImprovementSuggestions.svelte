<script lang="ts">
  /** An explicit read of the existing server analyzer, scoped to this open detail. */
  import { onMount } from "svelte";
  import { getSelfImprovementSuggestions } from "../../client.ts";
  import { absenceReason, refusalReason } from "../../data/absence.ts";
  import type { SelfImprovementSuggestions } from "../../../shared/wire-types.ts";
  import Answer from "../response/Answer.svelte";
  import { absent, failed, pending, refused, type Answer as ReadingAnswer } from "../response/grammar.ts";
  import { asOfTime } from "./instruments-data.ts";

  let { onClose }: { onClose: () => void } = $props();
  let heading: HTMLHeadingElement | undefined;
  let result = $state<SelfImprovementSuggestions | null>(null);
  let note = $state<ReadingAnswer<unknown>>(pending("current self-improving suggestions"));
  let busy = $state(false);
  let readAt = $state<number | null>(null);
  let mounted = false;
  let generation = 0;

  async function read(): Promise<void> {
    if (busy) return;
    const ownGeneration = ++generation;
    busy = true;
    result = null;
    readAt = null;
    note = pending("current self-improving suggestions");
    try {
      const response = await getSelfImprovementSuggestions();
      if (!mounted || generation !== ownGeneration) return;
      result = response;
      readAt = Date.now();
      if (response.suggestions.length === 0) {
        note = absent("No suggestions in the current measurements. Calls may not yet meet the configured sample or threshold requirements.");
      }
    } catch (error) {
      if (!mounted || generation !== ownGeneration) return;
      const reason = refusalReason(error);
      note = reason === null ? failed(absenceReason(error)) : refused(reason);
    } finally {
      if (mounted && generation === ownGeneration) busy = false;
    }
  }

  onMount(() => {
    mounted = true;
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView?.({ block: "nearest" });
    void read();
    return () => { mounted = false; generation += 1; };
  });
</script>

<section id="self-improving-suggestions" class="suggestions" aria-labelledby="suggestions-title" aria-busy={busy}>
  <header class="detail-head">
    <h3 id="suggestions-title" tabindex="-1" bind:this={heading}>Self-improving suggestions</h3>
    <div class="detail-verbs">
      <button type="button" class="verb" disabled={busy} onclick={() => void read()}>{result === null && !busy ? "Retry" : "Refresh"}</button>
      <button type="button" class="verb" onclick={onClose}>Close suggestions</button>
    </div>
  </header>
  <p class="context">Recorded calls on this server, across projects and chats. These are suggestions to investigate; nothing runs automatically.</p>
  {#if result !== null && result.suggestions.length > 0}
    <ol class="suggestion-list">
      {#each result.suggestions as item}
        <li>
          <p class="priority">{item.severity} priority · {item.area}</p>
          <h4>{item.signal}</h4>
          <p>{item.suggestion}</p>
        </li>
      {/each}
    </ol>
  {:else}
    <Answer answer={note} />
  {/if}
  {#if readAt !== null && result !== null}
    <p class="read-time">Read at {asOfTime(readAt)} · {result.count} returned{result.count === 1 ? " suggestion" : " suggestions"}. The list is bounded by the server's configured limit.</p>
  {/if}
</section>

<style>
  .suggestions { margin-top: var(--sp-3); padding: var(--sp-3); border: var(--hairline-w) solid var(--line-1); min-width: 0; }
  .detail-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: var(--sp-2); }
  h3, h4, p { margin: 0; overflow-wrap: anywhere; }
  h3 { color: var(--ink-1); font-size: var(--f-ui-size); }
  h4 { color: var(--ink-1); font-size: inherit; font-weight: 600; margin-bottom: var(--sp-1); }
  .detail-verbs { display: flex; flex-wrap: wrap; gap: var(--sp-2); }
  .context, .read-time { color: var(--ink-3); margin-top: var(--sp-2); max-width: 70ch; }
  .suggestion-list { list-style: none; margin: var(--sp-4) 0; padding: 0; max-width: 70ch; }
  li + li { margin-top: var(--sp-4); padding-top: var(--sp-3); border-top: var(--hairline-w) solid var(--line-1); }
  li { overflow-wrap: anywhere; }
  .priority { color: var(--ink-3); margin-bottom: var(--sp-1); }
  .read-time { font-size: var(--f-micro-size); }
</style>
