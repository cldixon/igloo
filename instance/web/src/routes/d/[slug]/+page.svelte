<script lang="ts">
  import { formatBytes, PageHeader, plural } from "@igloo/ui";

  let { data } = $props();
</script>

<svelte:head><title>{data.dataset.title ?? data.dataset.name}</title></svelte:head>

<div class="grid gap-6">
  <PageHeader
    title={data.dataset.title ?? data.dataset.name}
    description={data.dataset.description}
  >
    {#snippet meta()}
      {plural(data.versions.length, "version")} · {data.dataset.license ?? "no licence given"}
    {/snippet}
  </PageHeader>
  <ul class="grid gap-1">
    {#each data.files as file (file.path)}
      <li>
        <a href={file.href} class="data">{file.path}</a>
        <span class="text-meta text-muted">{formatBytes(file.size)}</span>
      </li>
    {/each}
  </ul>
</div>
