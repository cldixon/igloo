<script lang="ts">
  import type { Snippet } from "svelte";
  import { Band } from "@igloo/ui";

  /** The frame of the pages before the console: setting up, signing in, allowing a command line. */
  let { title, intro, children }: { title: string; intro?: string; children: Snippet } = $props();
</script>

<svelte:head><title>{title}</title></svelte:head>

<Band aurora size="lg">
  <div
    class="grid max-w-[30rem] gap-6 rounded-card border border-line-soft bg-surface p-6 shadow-2xl sm:p-8"
  >
    <div class="grid gap-2">
      <h1 class="text-section font-semibold">{title}</h1>
      {#if intro}<p class="text-muted">{intro}</p>{/if}
    </div>
    {@render children()}
  </div>
</Band>
