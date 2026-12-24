<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * The dark band at the top of a page that introduces something: the front
   * page, a dataset, an owner. It runs edge to edge, so it must be a direct
   * child of the page. `aurora` adds the halftone sweep on the right.
   */
  let {
    aurora = false,
    size = "md",
    children,
  }: { aurora?: boolean; size?: "md" | "lg"; children: Snippet } = $props();
</script>

<div class="ground band relative overflow-hidden">
  {#if aurora}<div class="aurora" aria-hidden="true"></div>{/if}
  <div class="relative {size === 'lg' ? 'py-16 sm:py-24' : 'pt-10 pb-12'}">
    {@render children()}
  </div>
</div>
