<script lang="ts">
  import type { Snippet } from "svelte";

  /** One word about a thing: public, private, draft, added. `strong` stands out in a list. */
  let { strong = false, children }: { strong?: boolean; children: Snippet } = $props();
</script>

<span
  class="inline-block rounded-full px-2.5 py-1 align-baseline font-mono text-label leading-none max-w-full truncate {strong
    ? 'bg-fg text-bg'
    : 'bg-sunken text-fg'}">{@render children()}</span
>
