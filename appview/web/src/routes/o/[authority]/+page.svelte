<script lang="ts">
  import { Avatar, DatasetRow, EmptyState, Section, hostOf } from "@igloo/ui";
  import { reportPath, row } from "$lib/paths.ts";

  let { data } = $props();
  let o = $derived(data.owner);
  let name = $derived(o.displayName ?? o.handle ?? o.did);
</script>

<svelte:head><title>{name} · igloo</title></svelte:head>

<div class="grid gap-8">
  <header class="flex flex-wrap items-center gap-4">
    <Avatar src={o.avatar} size={64} />
    <div class="grid min-w-0 gap-1">
      <h1 class="text-page font-semibold break-words">{name}</h1>
      <p class="text-meta text-muted">
        {#if o.handle}@{o.handle} ·{/if} <code class="data break-all">{o.did}</code>
      </p>
      {#if o.handle}
        <p class="text-meta">
          <a href="https://bsky.app/profile/{o.did}" rel="noopener">Bluesky ↗</a>
        </p>
      {/if}
    </div>
  </header>

  <Section title="Datasets">
    {#if data.datasets.length === 0}
      <EmptyState title="Nothing published yet" />
    {:else}
      <div>
        {#each data.datasets as d (d.slug)}<DatasetRow {...row(d, { withOwner: false })} />{/each}
      </div>
    {/if}
  </Section>

  {#if data.instances.length > 0}
    <Section title="Instances">
      <ul class="grid gap-3">
        {#each data.instances as i (i.url)}
          <li class="grid gap-0.5">
            <span
              ><a href={i.url} rel="nofollow noopener" class="font-semibold">{i.name}</a>
              <span class="data text-muted">{hostOf(i.url)}</span></span
            >
            {#if i.description}<span class="max-w-reading text-meta text-muted"
                >{i.description}</span
              >{/if}
          </li>
        {/each}
      </ul>
    </Section>
  {/if}

  <p class="border-t border-line-soft pt-3 text-meta text-muted">
    <a href={reportPath(o.did)}>Report this publisher</a>
  </p>
</div>
