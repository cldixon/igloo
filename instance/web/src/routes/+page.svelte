<script lang="ts">
  import {
    Avatar,
    Band,
    Button,
    DatasetRow,
    EmptyState,
    Loading,
    PageHeader,
    Section,
    plural,
  } from "@igloo/ui";
  import { listPublicDatasets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import { QUERYABLE, nameOf } from "$lib/text";

  let { data } = $props();
  let status = $derived(data.status);
  // The names of datasets are unique only within an account.
  const href = (did: string, slug: string, tab?: string) => {
    const query = new URLSearchParams({
      ...(status.mode === "multi" && { owner: did }),
      ...(tab && { tab }),
    }).toString();
    return `/d/${slug}${query && `?${query}`}`;
  };
</script>

{#if !status.claimed}
  <Band aurora size="lg">
    <div class="grid justify-items-start gap-5">
      <h1 class="text-page font-semibold">This instance isn't set up yet</h1>
      <p class="max-w-lg text-[1.125rem] text-fg/85">
        It will publish its owner's datasets from their own storage. Whoever deployed it can claim
        it with the setup code from its log.
      </p>
      <Button href="/admin" variant="primary">Set it up</Button>
    </div>
  </Band>
{:else}
  <Band aurora>
    <PageHeader
      title={status.name ?? "Datasets"}
      description={status.description ??
        "Datasets published from their owner's own storage. Query them here, or load them by name."}
    >
      {#snippet meta()}{#if status.owner}<span class="flex items-center gap-2.5 pt-1"
            ><Avatar name={nameOf(status.owner)} size={24} /><span
              >Published by <span class="text-fg">{nameOf(status.owner)}</span></span
            ></span
          >{/if}{/snippet}
    </PageHeader>
  </Band>
  <div>
    {#await listPublicDatasets()}
      <Loading />
    {:then { datasets }}
      {#if datasets.length > 0}
        <Section title={plural(datasets.length, "dataset")}>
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
                filesHref={href(owner.did, dataset.name, "files")}
                queryHref={version.formats?.some((f) => QUERYABLE.includes(f))
                  ? href(owner.did, dataset.name, "query")
                  : null}
              />
            {/each}
          </div>
        </Section>
      {:else}
        <EmptyState title="Nothing here yet">
          No public dataset has been published from this instance.
          {#snippet action()}{#if status.account}<Button href="/admin">Go to your datasets</Button
              >{/if}{/snippet}
        </EmptyState>
      {/if}
    {:catch error}
      <Problem {error} />
    {/await}
  </div>
{/if}
