<script lang="ts">
  import type { Snippet } from "svelte";

  /** One word about a thing: public, private, draft, added. `strong` stands out in a list. */
  let { strong = false, children }: { strong?: boolean; children: Snippet } = $props();
</script>

<span
  class="inline-block border px-1.5 align-baseline data leading-tight whitespace-nowrap {strong
    ? 'border-line text-fg'
    : 'border-line-soft text-muted'}">{@render children()}</span
>
