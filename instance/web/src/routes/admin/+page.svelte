<script lang="ts">
  import {
    Badge,
    Button,
    EmptyState,
    Loading,
    PageHeader,
    StatusMark,
    formatBytes,
    plural,
    timeAgo,
  } from "@igloo/ui";
  import type { Dataset } from "@igloo/shared";
  import { onMount } from "svelte";
  import { listDatasets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import UploadsOff from "$lib/components/UploadsOff.svelte";
  import { instance } from "$lib/instance.svelte";
  import { canPublish } from "$lib/text";

  let { data } = $props();
  let status = $derived(data.status);

  let datasets = $state<Dataset[] | null>(null);
  let error = $state<unknown>(null);
  let filter = $state("");
  let shown = $derived(
    datasets?.filter((d) =>
      `${d.slug} ${d.title ?? ""}`.toLowerCase().includes(filter.toLowerCase()),
    ) ?? [],
  );
  let limits = $derived(instance.detail?.limits);

  async function load() {
    try {
      datasets = (await listDatasets()).datasets;
      error = null;
    } catch (e) {
      error = e;
    }
  }
  onMount(() => {
    void load();
    // After a claim, datasets from an earlier instance come back in the background.
    const again = setTimeout(load, 4000);
    return () => clearTimeout(again);
  });

  const STATES = { draft: "not published", published: "published", unpublished: "unpublished" };
</script>

<svelte:head><title>Your datasets</title></svelte:head>

<div class="grid gap-6">
  <PageHeader title="Your datasets">
    {#snippet meta()}
      {#if limits && canPublish(status)}
        {formatBytes(limits.usedBytes)} of {formatBytes(limits.quotaBytes)} used
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if canPublish(status)}<Button href="/admin/new" variant="primary">New dataset</Button>{/if}
    {/snippet}
  </PageHeader>
  <UploadsOff {status} />
  <Problem {error} title="Couldn't list your datasets" />

  {#if datasets === null}
    {#if !error}<Loading />{/if}
  {:else if datasets.length === 0}
    <EmptyState title="No datasets yet">
      A dataset is a named set of files. Each time you publish it, igloo keeps that version for
      good.
      {#snippet action()}{#if canPublish(status)}<Button href="/admin/new"
            >Make the first one</Button
          >{/if}{/snippet}
    </EmptyState>
  {:else}
    {#if datasets.length > 10}
      <label class="grid max-w-form gap-1">
        <span class="text-meta">Filter</span>
        <input class="input" type="search" bind:value={filter} />
      </label>
    {/if}
    <ul class="border-t border-line-soft">
      {#each shown as d (d.slug)}
        <li class="grid gap-1 border-b border-line-soft py-3" data-dataset={d.slug}>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <a href="/admin/d/{d.slug}" class="font-semibold break-all">{d.slug}</a>
            <Badge strong={d.private}>{d.private ? "private" : "public"}</Badge>
            <StatusMark
              status={d.state === "published" ? "live" : "dark"}
              label={STATES[d.state]}
            />
          </div>
          {#if d.title}<p class="break-words">{d.title}</p>{/if}
          <p class="flex flex-wrap gap-x-3 gap-y-0.5 data text-muted">
            {#if d.latest}
              <span>v{d.latest.version}</span>
              <span>{plural(d.latest.record.files, "file")}</span>
              <span>{formatBytes(d.latest.record.bytes)}</span>
            {/if}
            <span>changed {timeAgo(d.updatedAt)}{timeAgo(d.updatedAt) === "now" ? "" : " ago"}</span
            >
            {#if d.draft && canPublish(status)}
              <span class="text-fg"
                >version {(d.latest?.version ?? 0) + 1} in preparation: {plural(
                  d.draft.files,
                  "file",
                )}{d.draft.failed ? `, ${d.draft.failed} failed` : ""}</span
              >
            {/if}
          </p>
        </li>
      {:else}
        <li class="py-3 text-muted">Nothing matches "{filter}".</li>
      {/each}
    </ul>
  {/if}
</div>
