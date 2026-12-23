<script lang="ts">
  import CopyButton from "./CopyButton.svelte";

  /** Code to load something, one block per tool, each with a copy button. */
  let { snippets }: { snippets: { label: string; code: string }[] } = $props();
</script>

<div class="grid gap-3">
  {#each snippets as s (s.label)}
    <div class="grid gap-1">
      <div class="flex items-baseline justify-between gap-3">
        <span class="eyebrow">{s.label}</span>
        <span class="text-meta"><CopyButton value={s.code} /></span>
      </div>
      <pre class="overflow-x-auto bg-sunken p-3 data">{s.code}</pre>
    </div>
  {/each}
</div>
