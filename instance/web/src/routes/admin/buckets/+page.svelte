<script lang="ts">
  import { Badge, Button, EmptyState, Loading, PageHeader, plural, timeAgo } from "@igloo/ui";
  import { listBuckets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import { provider } from "$lib/providers";

  let answer = listBuckets();
</script>

<svelte:head><title>Buckets</title></svelte:head>

<PageHeader title="Buckets" description="The storage this instance is connected to.">
  {#snippet actions()}<Button href="/admin/buckets/new" variant="primary">Connect a bucket</Button
    >{/snippet}
</PageHeader>

{#await answer}
  <Loading />
{:then { buckets }}
  {#if buckets.length === 0}
    <EmptyState title="No bucket yet">
      Connect one with a key that can only read, and choose which of its folders become datasets.
    </EmptyState>
  {:else}
    <ul class="overflow-hidden rounded-panel border border-line-soft">
      {#each buckets as b (b.name)}
        <li
          class="grid gap-x-6 gap-y-1.5 border-b border-line-soft px-5 py-4 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
          data-bucket={b.name}
        >
          <a href="/admin/buckets/{b.name}" class="group grid min-w-0 text-fg no-underline">
            <span class="font-medium break-words group-hover:underline">{b.name}</span>
            <span class="text-meta break-all text-muted"
              >{provider(b.provider).name} ·
              <span class="data">{b.bucket}{b.prefix && `/${b.prefix}`}</span></span
            >
          </a>
          <span class="flex flex-wrap items-center gap-2 sm:justify-end">
            <Badge>{b.access === "read" ? "read-only" : "allows uploads"}</Badge>
            <Badge>{plural(b.datasets, "dataset")}</Badge>
          </span>
          {#if b.lastCheck && !b.lastCheck.ok}
            <p class="col-span-full text-meta">
              <span class="text-danger"
                >{b.lastCheck.problem?.message ?? "The last check failed."}</span
              >
              <span class="text-muted">Checked {timeAgo(b.lastCheck.at)}.</span>
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
{:catch error}
  <Problem {error} />
{/await}
