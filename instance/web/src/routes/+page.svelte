<script lang="ts">
  import { EmptyState, Loading, Notice, PageHeader } from "@igloo/ui";
  import { listPublicDatasets } from "$lib/api";

  let { data } = $props();
</script>

<div class="grid gap-6">
  <PageHeader title={data.status.name ?? "Datasets"} description={data.status.description} />
  {#await listPublicDatasets()}
    <Loading />
  {:then { datasets }}
    <ul class="grid gap-3">
      {#each datasets as { owner, dataset, version } (`${owner.did}/${dataset.name}`)}
        <li>
          <a href="/d/{dataset.name}?owner={encodeURIComponent(owner.did)}"
            >{dataset.title ?? dataset.name}</a
          >
          <span class="text-meta text-muted">
            {owner.handle ?? owner.did}/{dataset.name} · version {version.version}
          </span>
        </li>
      {:else}
        <EmptyState title="Nothing in here yet">
          Nothing has been published for everyone from this instance.
        </EmptyState>
      {/each}
    </ul>
  {:catch error}
    <Notice tone="error">{error.message}</Notice>
  {/await}
</div>
