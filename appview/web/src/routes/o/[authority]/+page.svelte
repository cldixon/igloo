<script lang="ts">
  import { Avatar, Band, DatasetRow, EmptyState, Section, hostOf } from "@igloo/ui";
  import { reportPath, row } from "$lib/paths.ts";

  let { data } = $props();
  let o = $derived(data.owner);
  let name = $derived(o.displayName ?? o.handle ?? o.did);
</script>

<svelte:head><title>{name} · igloo</title></svelte:head>

<Band aurora>
  <header class="flex flex-wrap items-center gap-5">
    <Avatar src={o.avatar} name={o.displayName ?? o.handle} size={72} />
    <div class="grid min-w-0 gap-1.5">
      <h1 class="text-page font-semibold break-words">{name}</h1>
      <p class="flex flex-wrap gap-x-4 gap-y-1 text-meta text-muted">
        {#if o.handle}
          <span class="text-fg">@{o.handle}</span>
          <a href="https://bsky.app/profile/{o.did}" rel="noopener">Bluesky ↗</a>
        {/if}
        <code class="data break-all">{o.did}</code>
      </p>
    </div>
  </header>
</Band>

<div class="grid gap-12">
  <Section title="Datasets">
    {#if data.datasets.length === 0}
      <EmptyState title="Nothing published yet" />
    {:else}
      <div class="border-t border-line-soft">
        {#each data.datasets as d (d.slug)}<DatasetRow {...row(d, { withOwner: false })} />{/each}
      </div>
    {/if}
  </Section>

  {#if data.instances.length > 0}
    <Section title="Instances">
      <ul class="grid gap-4 sm:grid-cols-2">
        {#each data.instances as i (i.url)}
          <li class="tile grid content-start gap-1">
            <a href={i.url} rel="nofollow noopener" class="font-medium">{i.name}</a>
            <span class="data text-muted">{hostOf(i.url)}</span>
            {#if i.description}<span class="text-meta">{i.description}</span>{/if}
          </li>
        {/each}
      </ul>
    </Section>
  {/if}

  <p class="border-t border-line-soft pt-3 text-meta text-muted">
    <a href={reportPath(o.did)}>Report this publisher</a>
  </p>
</div>
