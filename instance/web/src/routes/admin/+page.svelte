<script lang="ts">
  import type { Bucket, Dataset } from "@igloo/api";
  import {
    Badge,
    Button,
    EmptyState,
    Loading,
    PageHeader,
    Stat,
    formatBytes,
    plural,
  } from "@igloo/ui";
  import { listBuckets, listDatasets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";

  let answer = Promise.all([listDatasets(), listBuckets()]);
  let filter = $state("");

  const COLUMNS =
    "items-center gap-x-6 gap-y-2 px-5 grid-cols-[1fr_auto] lg:grid-cols-[minmax(0,1fr)_14rem_9rem_8rem]";
  const total = (datasets: Dataset[], of: "files" | "bytes") =>
    datasets.reduce((sum, d) => sum + (d.stats?.[of] ?? 0), 0);
  const addFrom = (buckets: Bucket[]) =>
    buckets.length === 1 ? `/admin/buckets/${buckets[0]!.name}` : "/admin/buckets";
</script>

<svelte:head><title>Your datasets</title></svelte:head>

{#await answer}
  <PageHeader title="Your datasets" />
  <Loading />
{:then [{ datasets }, { buckets }]}
  {#if buckets.length === 0 && datasets.length === 0}
    <div class="grid justify-items-start gap-6 py-6 sm:py-12">
      <h1 class="max-w-xl text-page font-semibold">Connect your storage</h1>
      <p class="max-w-lg text-[1.125rem] text-muted">
        Igloo works with the files already in your bucket. Connect it with a key that can only read,
        choose some folders, and each one gets a page and an address.
      </p>
      <Button href="/admin/buckets/new" variant="primary">Connect a bucket</Button>
    </div>
  {:else}
    <PageHeader
      title="Your datasets"
      description="Each one is a folder in your storage, with a name and an address of its own."
    >
      {#snippet actions()}
        <Button href={addFrom(buckets)} variant="primary">Add a dataset</Button>
      {/snippet}
    </PageHeader>
    {#if datasets.length === 0}
      <EmptyState title="Your storage is connected">
        Now choose which folders become datasets. They stay private until you make them public.
        {#snippet action()}<Button href={addFrom(buckets)}>Choose folders</Button>{/snippet}
      </EmptyState>
    {:else}
      {const open = $derived(datasets.filter((d) => d.public).length)}
      {const shown = $derived(
        datasets.filter((d) =>
          `${d.slug} ${d.title ?? ""}`.toLowerCase().includes(filter.trim().toLowerCase()),
        ),
      )}
      <div class="grid gap-3 sm:grid-cols-3">
        <Stat
          label="Datasets"
          value={String(datasets.length)}
          note="{open} public, {datasets.length - open} private"
        />
        <Stat
          label="Data"
          value={formatBytes(total(datasets, "bytes"))}
          note={plural(total(datasets, "files"), "file")}
        />
        <Stat
          label="Buckets"
          value={String(buckets.length)}
          note={buckets.every((b) => b.access === "read") ? "read-only" : "some allow uploads"}
        />
      </div>
      {#if datasets.length > 10}
        <input
          class="input max-w-form"
          type="search"
          placeholder="Find a dataset"
          aria-label="Find a dataset"
          bind:value={filter}
        />
      {/if}
      <div class="overflow-hidden rounded-panel border border-line-soft border-t-3 border-t-second">
        <div
          class="{COLUMNS} hidden border-b border-line-soft py-3 eyebrow lg:grid"
          aria-hidden="true"
        >
          <span>Name</span><span>Files</span><span>From</span><span>Who can see it</span>
        </div>
        <ul>
          {#each shown as d (d.slug)}
            <li
              class="{COLUMNS} grid border-b border-line-soft py-4 last:border-b-0"
              data-dataset={d.slug}
            >
              <a href="/admin/d/{d.slug}" class="group grid min-w-0 text-fg no-underline">
                <span class="font-medium break-words group-hover:underline"
                  >{d.title ?? d.slug}</span
                >
                {#if d.title}<span class="data break-all text-muted">{d.slug}</span>{/if}
              </a>
              <span class="order-first col-start-2 row-start-1 lg:order-last lg:col-start-4"
                ><Badge>{d.public ? "public" : "private"}</Badge></span
              >
              <span class="data max-lg:col-span-full">
                {#if d.stats}{d.stats.partial ? "over " : ""}{plural(d.stats.files, "file")} · {formatBytes(
                    d.stats.bytes,
                  )}{:else}<span class="text-muted">{d.problem ? "-" : "counting…"}</span>{/if}
              </span>
              <span class="data break-all text-muted max-lg:hidden">{d.source?.bucket ?? ""}</span>
              {#if d.problem}
                <p class="col-span-full text-meta">
                  <span class="text-danger">{d.problem.message}</span>
                  {d.problem.hint}
                </p>
              {/if}
            </li>
          {:else}
            <li class="px-5 py-4 text-muted">Nothing matches "{filter}".</li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
{:catch error}
  <PageHeader title="Your datasets" />
  <Problem {error} />
{/await}
