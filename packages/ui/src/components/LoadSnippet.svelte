<script lang="ts">
  import CopyButton from "./CopyButton.svelte";

  /** Code to load something, one block per tool, each with a copy button. */
  let { snippets }: { snippets: { label: string; code: string }[] } = $props();
</script>

<div class="grid gap-4">
  {#each snippets as s (s.label)}
    <div class="grid gap-2">
      <div class="flex items-baseline justify-between gap-3">
        <span class="eyebrow">{s.label}</span>
        <span class="text-meta"><CopyButton value={s.code} /></span>
      </div>
      <pre class="code-block wrap-anywhere whitespace-pre-wrap">{s.code}</pre>
    </div>
  {/each}
</div>
