<script lang="ts">
  import { DatasetRow, EmptyState, Loading, PageHeader } from "@igloo/ui";
  import { listPublicDatasets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import { nameOf } from "$lib/text";

  let { data } = $props();
  let status = $derived(data.status);
  // The names of datasets are unique only within an account.
  const href = (did: string, slug: string) =>
    `/d/${slug}${status.mode === "multi" ? `?owner=${encodeURIComponent(did)}` : ""}`;
</script>

{#if !status.claimed}
  <EmptyState title="This instance isn't set up yet">
    Whoever deployed it can claim it with the setup code from its log.
    {#snippet action()}<a href="/admin">Set it up</a>{/snippet}
  </EmptyState>
{:else}
  <div class="grid gap-6">
    <PageHeader title={status.name ?? "Datasets"} description={status.description}>
      {#snippet meta()}{#if status.owner}Published by {nameOf(status.owner)}{/if}{/snippet}
    </PageHeader>
    {#await listPublicDatasets()}
      <Loading />
    {:then { datasets }}
      {#if datasets.length > 0}
        <div class="border-t border-line-soft">
          {#each datasets as { owner, dataset, version } (`${owner.did}/${dataset.name}`)}
            <DatasetRow
              name="{nameOf(owner)}/{dataset.name}"
              href={href(owner.did, dataset.name)}
              title={dataset.title}
              description={dataset.description}
              license={dataset.license}
              tags={dataset.tags}
              latest={version}
              updatedAt={dataset.updatedAt ?? version.createdAt}
            />
          {/each}
        </div>
      {:else}
        <EmptyState title="Nothing here yet">
          No public dataset has been published from this instance.
          {#snippet action()}{#if status.account}<a href="/admin">Go to your datasets</a
              >{/if}{/snippet}
        </EmptyState>
      {/if}
    {:catch error}
      <Problem {error} />
    {/await}
  </div>
{/if}
