<script lang="ts">
  import { Band, Button, DatasetRow, EmptyState, Section, Steps, hostOf } from "@igloo/ui";
  import SearchForm from "$lib/SearchForm.svelte";
  import { row, searchPath } from "$lib/paths.ts";

  let { data } = $props();
</script>

{#if data.first}
  <Band aurora size="lg">
    <div class="grid justify-items-start gap-6">
      <h1 class="text-hero font-semibold">Datasets,<br />shared from home.</h1>
      <p class="max-w-lg text-[1.125rem] text-fg/85">
        Find data that people publish from their own storage. Query it in your browser, or load it
        by name in one line of code.
      </p>
      <div class="w-full"><SearchForm /></div>
      <p class="flex flex-wrap gap-x-6 gap-y-2 text-meta">
        <a href="/search">Browse all datasets</a>
        <a href="/deploy">Publish your own</a>
      </p>
    </div>
  </Band>

  <section aria-label="How Igloo works" class="pt-4">
    <Steps
      steps={[
        {
          title: "People host their own data",
          text: "Each publisher runs a small server, an igloo, on top of storage they control. The files never leave it.",
        },
        {
          title: "Igloo lists it",
          text: "Publishing puts a public record in the owner's AT Protocol account, the kind Bluesky uses. This site reads those records.",
        },
        {
          title: "You load it by name",
          text: "Files come straight from the owner. The igloo client checks every one against its published hash.",
        },
      ]}
    />
  </section>
{/if}

<div class="grid gap-x-16 gap-y-12 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
  <Section title={data.first ? "Recently updated" : "Older datasets"}>
    {#if data.datasets.length === 0}
      <EmptyState title={data.first ? "Nothing published yet" : "That's everything"}>
        New publishers are looked at once before their datasets appear here.
        {#snippet action()}<Button href="/deploy">Publish a dataset</Button>{/snippet}
      </EmptyState>
    {:else}
      <div class="border-t border-line-soft">
        {#each data.datasets as d (`${d.did}/${d.slug}`)}<DatasetRow {...row(d)} />{/each}
      </div>
      {#if data.cursor}<div class="pt-2">
          <Button href="/?cursor={encodeURIComponent(data.cursor)}">Older</Button>
        </div>{/if}
    {/if}
  </Section>

  <aside class="grid gap-6">
    {#if data.tags.length > 0}
      <section class="tile grid gap-3">
        <h2 class="eyebrow">Topics</h2>
        <ul class="flex flex-wrap gap-x-4 gap-y-1.5 text-meta">
          {#each data.tags as t (t.tag)}
            <li>
              <a href={searchPath({ tag: t.tag })}>{t.tag}</a>
              <span class="data text-muted">{t.datasets}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if data.instances.length > 0}
      <section class="tile grid gap-3">
        <div class="flex items-baseline justify-between gap-3">
          <h2 class="eyebrow">Instances</h2>
          <a href="/instances" class="text-meta">All instances</a>
        </div>
        <ul class="grid gap-3">
          {#each data.instances as i (`${i.did} ${i.url}`)}
            <li class="grid">
              <a
                href={i.url}
                rel="nofollow noopener"
                class="truncate font-medium text-fg no-underline hover:underline">{i.name}</a
              >
              <span class="truncate data text-muted">{hostOf(i.url)}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    <section class="ground card grid justify-items-start gap-3">
      <h2 class="text-title font-semibold">Build your own igloo</h2>
      <p class="text-meta text-muted">
        Share datasets from your own storage, public or private. You need a bucket and a place to
        run one container.
      </p>
      <Button href="/deploy" variant="primary" size="sm">How to publish</Button>
    </section>
  </aside>
</div>
