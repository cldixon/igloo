<script lang="ts">
  import type { Dataset } from "@igloo/api";
  import { queryable } from "@igloo/query";
  import { Badge, Button, formatBytes, plural } from "@igloo/ui";

  /** One dataset on the front page. */
  let { dataset: d }: { dataset: Dataset } = $props();
  let name = $derived(d.title || d.slug);
</script>

<article
  class="grid gap-x-6 gap-y-3 border-b border-line-soft py-6 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"
  data-dataset={d.slug}
>
  <div class="grid min-w-0 gap-1.5">
    <p class="flex flex-wrap items-center gap-2 data text-muted">
      <span class="break-all">/{d.slug}</span>
      {#if !d.public}<Badge strong>private</Badge>{/if}
    </p>
    <h3 class="text-[1.375rem] leading-tight font-semibold tracking-[-0.02em] break-words">
      <a href="/{d.slug}" class="text-fg no-underline hover:underline">{name}</a>
    </h3>
    {#if d.description}<p class="line-clamp-2 max-w-reading break-words text-muted">
        {d.description}
      </p>{/if}
    <ul
      class="flex flex-wrap items-center gap-2 pt-1 [&>li]:flex [&>li]:items-center"
      aria-label="Facts"
    >
      {#if d.stats}
        {#if d.stats.formats.length > 0}<li><Badge>{d.stats.formats.join(" · ")}</Badge></li>{/if}
        <li>
          <Badge>{d.stats.partial ? "over " : ""}{plural(d.stats.files, "file")}</Badge>
        </li>
        <li><Badge>{formatBytes(d.stats.bytes)}</Badge></li>
      {/if}
      {#if d.license}<li class="max-w-full"><Badge>{d.license}</Badge></li>{/if}
      {#each d.tags as tag (tag)}<li class="data leading-6 text-muted">#{tag}</li>{/each}
    </ul>
  </div>
  <div class="flex gap-2">
    <Button size="sm" href="/{d.slug}?tab=files"
      >Files<span class="sr-only"> of {name}</span></Button
    >
    {#if d.stats?.formats.some(queryable)}<Button
        size="sm"
        variant="primary"
        href="/{d.slug}?tab=query">Query<span class="sr-only"> {name}</span></Button
      >{/if}
  </div>
</article>
