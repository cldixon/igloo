<script lang="ts">
  import { page } from "$app/state";
  import { Band, Button, EmptyState, Loading, PageHeader, Section, plural } from "@igloo/ui";
  import { listDatasets } from "$lib/api";
  import DatasetRow from "$lib/components/DatasetRow.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import UseIt from "$lib/components/UseIt.svelte";
  import { hostName, mcpSnippet } from "$lib/snippets";

  let { data } = $props();
  let signedIn = $derived(data.auth.signedIn);
  let origin = $derived(page.url.origin);
  let datasets = $derived.by(() => {
    void signedIn;
    return listDatasets();
  });
  let filter = $state("");
</script>

{#if data.auth.setup}
  <Band aurora size="lg">
    <div class="grid justify-items-start gap-5">
      <h1 class="max-w-xl text-page font-semibold">Welcome to your new Igloo</h1>
      <p class="max-w-lg text-[1.125rem] text-fg/85">
        It is running, and nobody owns it yet. Choose a password, connect your storage, and your
        folders become datasets.
      </p>
      <Button href="/setup" variant="primary">Set it up</Button>
    </div>
  </Band>
{:else}
  <Band aurora>
    <PageHeader
      title={data.instance.name}
      description={data.instance.description ??
        "Datasets from their owner's own storage. Look through them here, or use them from your own tools."}
    >
      {#snippet actions()}{#if signedIn}<Button href="/admin">Open the console</Button
          >{/if}{/snippet}
    </PageHeader>
  </Band>
  <div>
    {#await datasets}
      <Loading />
    {:then { datasets }}
      {#if datasets.length > 0}
        {const words = $derived(filter.toLowerCase().split(/\s+/).filter(Boolean))}
        {const shown = $derived(
          datasets.filter((d) => {
            const text = [d.slug, d.title, d.description, ...d.tags].join(" ").toLowerCase();
            return words.every((word) => text.includes(word));
          }),
        )}
        <div class="grid gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
          <Section title={plural(datasets.length, "dataset")}>
            {#snippet actions()}
              {#if datasets.length > 8}
                <input
                  class="input"
                  type="search"
                  placeholder="Find a dataset"
                  aria-label="Find a dataset"
                  bind:value={filter}
                />
              {/if}
            {/snippet}
            <div class="border-t border-line-soft">
              {#each shown as dataset (dataset.slug)}<DatasetRow {dataset} />{:else}
                <p class="py-6 text-muted">Nothing matches "{filter}".</p>{/each}
            </div>
          </Section>
          <aside>
            <UseIt
              title="Use them from your tools"
              snippets={[
                {
                  id: "cli",
                  tab: "Terminal",
                  code: `igloo ls ${hostName(origin)}`,
                  note: "Lists what is here.",
                },
                {
                  id: "python",
                  tab: "Python",
                  code: `# pip install igloo-data\nimport igloo\n\nigloo.datasets("${hostName(origin)}")`,
                },
                mcpSnippet(origin),
              ]}
            />
          </aside>
        </div>
      {:else if signedIn}
        <EmptyState title="Nothing here yet">
          Connect a bucket and choose some folders. They stay private until you make them public.
          {#snippet action()}<Button href="/admin" variant="primary">Open the console</Button
            >{/snippet}
        </EmptyState>
      {:else}
        <EmptyState title="Nothing public yet">
          The owner of this instance hasn't made any datasets public. If this is yours, sign in to
          see the private ones.
          {#snippet action()}<Button href="/login">Sign in</Button>{/snippet}
        </EmptyState>
      {/if}
    {:catch error}
      <Problem {error} title="The datasets can't be listed right now" />
    {/await}
  </div>
{/if}
