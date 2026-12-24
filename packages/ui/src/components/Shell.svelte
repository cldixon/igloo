<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * The frame every igloo page sits in: the top bar on the dark ground, the
   * page, and a footer. A page's direct children sit in the middle column; a
   * Band runs edge to edge. With `side`, the page is the console: a column of
   * links on the left (a row on a phone) and the page beside it.
   */
  let {
    brand,
    nav,
    account,
    side,
    footer,
    children,
  }: {
    brand: Snippet;
    nav?: Snippet;
    account?: Snippet;
    side?: Snippet;
    footer?: Snippet;
    children: Snippet;
  } = $props();
</script>

<a
  href="#main"
  class="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:bg-bg focus:p-2"
  >Skip to content</a
>
<div class="flex min-h-dvh flex-col">
  <header class="ground border-b border-line-soft {side ? 'px-4 sm:px-7' : 'band'}">
    <div class="flex min-h-16 flex-wrap items-center gap-x-8 py-2">
      <div class="flex min-w-0 shrink items-center">{@render brand()}</div>
      {#if nav}
        <nav
          aria-label="Main"
          class="order-last flex w-full items-center gap-6 overflow-x-auto py-1 text-meta sm:order-none sm:w-auto"
        >
          {@render nav()}
        </nav>
      {/if}
      <div class="ml-auto flex min-w-0 items-center gap-5 text-meta">{@render account?.()}</div>
    </div>
  </header>
  {#if side}
    <div class="grid flex-1 content-start md:grid-cols-[15rem_minmax(0,1fr)] md:content-stretch">
      <div class="min-w-0 border-line-soft max-md:border-b md:border-r">{@render side()}</div>
      <main id="main" class="w-full max-w-page min-w-0 px-4 py-8 sm:px-10 sm:py-10">
        {@render children()}
      </main>
    </div>
  {:else}
    <main id="main" class="columns flex-1">
      {@render children()}
    </main>
  {/if}
  {#if footer}
    <footer class="border-t border-line-soft {side ? 'px-4 sm:px-7' : 'band'}">
      <div class="py-6 text-meta text-muted">{@render footer()}</div>
    </footer>
  {/if}
</div>
