<script lang="ts">
  import type { Snippet } from "svelte";

  /** Nothing here yet: a short title, a sentence, and the next step. */
  let {
    title,
    level = 2,
    children,
    action,
  }: { title: string; level?: 1 | 2; children?: Snippet; action?: Snippet } = $props();
</script>

<div
  class="grid justify-items-start gap-2 rounded-card border border-dashed border-edge px-6 py-10"
>
  <svelte:element this={`h${level}`} class="text-title font-semibold">{title}</svelte:element>
  {#if children}<div class="max-w-reading text-meta text-muted">{@render children()}</div>{/if}
  {#if action}<div class="pt-2">{@render action()}</div>{/if}
</div>
