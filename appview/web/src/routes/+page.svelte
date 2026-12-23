<script lang="ts">
  import { DatasetRow, EmptyState, Section } from "@igloo/ui";
  import SearchForm from "$lib/SearchForm.svelte";
  import { row, searchPath } from "$lib/paths.ts";

  let { data } = $props();
</script>

<div class="grid gap-8">
  {#if data.first}
    <section class="grid gap-3">
      <h1 class="text-hero font-semibold tracking-tight">datasets, from their owners.</h1>
      <p class="max-w-reading">
        People publish datasets from their own storage and announce them on AT Protocol. Find one
        here, then load it by name. Every file is checked against its published hash.
      </p>
    </section>
  {/if}

  <SearchForm />

  {#if data.first && data.tags.length > 0}
    <p class="flex flex-wrap gap-x-3 gap-y-1 text-meta">
      <span class="text-muted">by topic:</span>
      {#each data.tags as t (t.tag)}
        <a href={searchPath({ tag: t.tag })}
          >{t.tag}<span class="data text-muted">&nbsp;{t.datasets}</span></a
        >
      {/each}
    </p>
  {/if}

  <Section title="Recently updated">
    {#if data.datasets.length === 0}
      <EmptyState title={data.first ? "Nothing published yet" : "That's everything"}>
        New publishers are looked at once before their datasets appear here.
        {#snippet action()}<a href="/deploy">Publish a dataset</a>{/snippet}
      </EmptyState>
    {:else}
      <div>
        {#each data.datasets as d (`${d.did}/${d.slug}`)}<DatasetRow {...row(d)} />{/each}
      </div>
      {#if data.cursor}<a href="/?cursor={encodeURIComponent(data.cursor)}">older →</a>{/if}
    {/if}
  </Section>
</div>
