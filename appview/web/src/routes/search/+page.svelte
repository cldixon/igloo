<script lang="ts">
  import { Button, DatasetRow, EmptyState, Field, Notice, PageHeader } from "@igloo/ui";
  import { row, searchPath } from "$lib/paths.ts";

  let { data } = $props();
  let given = $derived(
    Object.fromEntries(Object.entries(data.given).filter(([, value]) => value !== "")),
  );
  let filtered = $derived(Object.keys(given).length > 0);

  const TYPES = ["BIGINT", "INTEGER", "DOUBLE", "VARCHAR", "BOOLEAN", "DATE", "TIMESTAMP"];
  const FORMATS = ["parquet", "csv", "tsv", "json", "jsonl", "arrow"];
</script>

<svelte:head
  ><title>{data.given.q ? `${data.given.q} · search` : "Datasets"} · igloo</title></svelte:head
>

<div class="grid gap-8">
  <PageHeader
    title="Datasets"
    description="Everything listed here, newest first. Search by words, or by what is inside the files, such as a column's name or type."
  />
  <form method="get" action="/search" role="search" class="tile grid gap-4">
    <Field label="Words" hint="In the title, description, tags, README or name. All must match.">
      <input class="input" type="search" name="q" value={data.given.q} maxlength="300" />
    </Field>
    <div class="grid grid-cols-2 gap-4 md:grid-cols-5">
      <Field label="Column">
        <input class="input data" name="column" value={data.given.column} placeholder="site_id" />
      </Field>
      <Field label="Column type">
        <input
          class="input data"
          name="type"
          value={data.given.type}
          placeholder="DOUBLE"
          list="types"
        />
      </Field>
      <Field label="File format">
        <select class="input" name="format" value={data.given.format.toLowerCase()}>
          <option value="">any</option>
          {#each FORMATS as f (f)}<option value={f}>{f}</option>{/each}
        </select>
      </Field>
      <Field label="Tag">
        <input class="input" name="tag" value={data.given.tag} placeholder="water" />
      </Field>
      <Field label="Owner">
        <input class="input" name="owner" value={data.given.owner} placeholder="example.com" />
      </Field>
    </div>
    <datalist id="types"
      >{#each TYPES as t (t)}<option value={t}></option>{/each}</datalist
    >
    <div class="flex items-center gap-4">
      <Button type="submit" variant="primary">Search</Button>
      {#if filtered}<a href="/search" class="text-meta">Clear</a>{/if}
    </div>
  </form>

  {#if data.problem}
    <Notice tone="error">{data.problem}</Notice>
  {:else if data.datasets.length === 0}
    <EmptyState title="No datasets match">Try fewer words or filters.</EmptyState>
  {:else}
    <section aria-label="Results" class="border-t border-line-soft">
      {#each data.datasets as d (`${d.did}/${d.slug}`)}<DatasetRow {...row(d)} />{/each}
    </section>
    {#if data.cursor}<div>
        <Button href={searchPath({ ...given, cursor: data.cursor })}>More</Button>
      </div>{/if}
  {/if}
</div>
