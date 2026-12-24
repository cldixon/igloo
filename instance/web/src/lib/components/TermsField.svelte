<script lang="ts">
  import type { Terms } from "@igloo/shared";

  /** The terms themselves, beside the box that accepts them: nobody accepts what isn't shown. */
  let { terms, accepted = $bindable(false) }: { terms: Terms; accepted?: boolean } = $props();
  let paragraphs = $derived(terms.text.split(/\n{2,}/));
</script>

<section class="grid gap-2" aria-labelledby="terms-title" data-terms={terms.version}>
  <h3 id="terms-title" class="font-semibold">{terms.title}</h3>
  <!-- It scrolls, so the keyboard has to reach it. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="grid max-h-56 gap-2 overflow-y-auto rounded-input border border-line-soft bg-sunken p-3 text-meta"
    role="region"
    aria-labelledby="terms-title"
    tabindex="0"
  >
    {#each paragraphs as paragraph, i (i)}<p>{paragraph}</p>{/each}
  </div>
  <p class="text-meta text-muted">
    Version <span class="data">{terms.version}</span>.
    {#if terms.draft}This is a draft: no lawyer has read it yet.{/if}
  </p>
  <label class="check">
    <input type="checkbox" name="terms" bind:checked={accepted} required />
    <span>I accept this site's terms, as shown here.</span>
  </label>
</section>
