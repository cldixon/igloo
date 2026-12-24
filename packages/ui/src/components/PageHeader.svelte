<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * The top of a page: optional breadcrumb, title, description, a meta line,
   * and an actions column that drops below the text on narrow screens.
   */
  let {
    title,
    eyebrow,
    description,
    crumbs,
    status,
    meta,
    actions,
  }: {
    title: string;
    eyebrow?: string;
    description?: string | null;
    crumbs?: Snippet;
    status?: Snippet;
    meta?: Snippet;
    actions?: Snippet;
  } = $props();
</script>

<header class="grid gap-4">
  {@render crumbs?.()}
  <div class="grid gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
    <div class="grid min-w-0 gap-3">
      {#if eyebrow}<span class="eyebrow">{eyebrow}</span>{/if}
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1 class="text-page font-semibold break-words">{title}</h1>
        {@render status?.()}
      </div>
      {#if description}<p class="max-w-reading text-[1.0625rem] text-muted">{description}</p>{/if}
      {#if meta}<div class="text-meta text-muted">{@render meta()}</div>{/if}
    </div>
    {#if actions}<div class="flex flex-wrap items-center gap-2 md:justify-end">
        {@render actions()}
      </div>{/if}
  </div>
</header>
