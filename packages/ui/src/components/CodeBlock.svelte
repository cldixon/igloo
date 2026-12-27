<script lang="ts">
  import CopyButton from "./CopyButton.svelte";

  /** Code to copy, with what it is above it. */
  let { label, code }: { label: string; code: string } = $props();
</script>

<div class="grid gap-2">
  <div class="flex items-baseline justify-between gap-3">
    <span class="eyebrow">{label}</span>
    <span class="text-meta"><CopyButton value={code} what={label} /></span>
  </div>
  <pre class="code-block wrap-anywhere whitespace-pre-wrap">{code}</pre>
</div>
