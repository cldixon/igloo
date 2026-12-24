<script lang="ts">
  import { Button, EmptyState, PageHeader, hostOf } from "@igloo/ui";
  import { ownerPath } from "$lib/paths.ts";

  let { data } = $props();
</script>

<svelte:head><title>Instances · igloo</title></svelte:head>

<div class="grid gap-8">
  <PageHeader
    title="Instances"
    description="An instance is an owner's own server, their igloo. It publishes their datasets and hands out the files. These belong to people with datasets on this site."
  >
    {#snippet actions()}<Button href="/deploy">Run your own</Button>{/snippet}
  </PageHeader>
  {#if data.instances.length === 0}
    <EmptyState title="No instances yet">
      {#snippet action()}<Button href="/deploy">Run one</Button>{/snippet}
    </EmptyState>
  {:else}
    <ul class="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
      {#each data.instances as i (`${i.did} ${i.url}`)}
        <li class="card grid content-start gap-3">
          <div class="grid gap-0.5">
            <a
              href={i.url}
              rel="nofollow noopener"
              class="text-title font-semibold break-words text-fg no-underline hover:underline"
              >{i.name}</a
            >
            <span class="data break-all text-link">{hostOf(i.url)}</span>
          </div>
          {#if i.description}<p class="text-meta break-words text-muted">{i.description}</p>{/if}
          <p class="text-meta break-all">
            <span class="text-muted">Run by</span>
            <a href={ownerPath(i)}>{i.handle ?? i.did}</a>
          </p>
        </li>
      {/each}
    </ul>
  {/if}
</div>
