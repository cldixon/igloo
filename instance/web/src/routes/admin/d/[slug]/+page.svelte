<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { DatasetDetail } from "@igloo/api";
  import {
    Badge,
    Breadcrumbs,
    Button,
    EmptyState,
    Loading,
    Notice,
    PageHeader,
    Section,
    TabNav,
    formatBytes,
    plural,
  } from "@igloo/ui";
  import { datasetPlace, forgetDataset, getDetail } from "$lib/api";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import DetailsForm from "$lib/components/DetailsForm.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import SharePanel from "$lib/components/SharePanel.svelte";
  import UploadPanel from "$lib/components/UploadPanel.svelte";
  import { ApiError } from "$lib/errors";

  let slug = $derived(page.params.slug!);
  let dataset = $state<DatasetDetail | null>(null);
  let error = $state<unknown>(null);
  let missing = $derived(error instanceof ApiError && error.status === 404);
  let forgetting = $state(false);

  async function load() {
    const wanted = slug;
    try {
      const found = await getDetail(datasetPlace(wanted));
      if (wanted === slug) dataset = found;
      error = null;
    } catch (e) {
      error = e;
    }
  }
  $effect(() => {
    void slug;
    void load();
  });

  const TABS = [
    { id: "details", label: "Details", href: "?" },
    { id: "sharing", label: "Sharing", href: "?tab=sharing" },
    { id: "upload", label: "Upload", href: "?tab=upload" },
  ];
  let tab = $derived(TABS.find((t) => t.id === page.url.searchParams.get("tab"))?.id ?? "details");
</script>

<svelte:head><title>{dataset?.title ?? slug}</title></svelte:head>

{#if missing}
  <EmptyState title="No dataset called {slug}">
    It may have been renamed or forgotten.
    {#snippet action()}<Button href="/admin">See your datasets</Button>{/snippet}
  </EmptyState>
{:else}
  <Problem {error} />
  {#if !dataset}
    {#if !error}<Loading />{/if}
  {:else}
    {const d = $derived(dataset)}
    <PageHeader title={d.title ?? d.slug}>
      {#snippet crumbs()}<Breadcrumbs
          items={[{ label: "datasets", href: "/admin" }, { label: d.slug }]}
        />{/snippet}
      {#snippet status()}<Badge>{d.public ? "public" : "private"}</Badge>{/snippet}
      {#snippet meta()}
        {#if d.source}<a href="/admin/buckets/{d.source.bucket}" class="data">{d.source.bucket}</a
          ><span class="data break-all">/{d.source.prefix}</span>{/if}
        {#if d.stats}
          · {d.stats.partial ? "over " : ""}{plural(d.stats.files, "file")} · {formatBytes(
            d.stats.bytes,
          )}{/if}
      {/snippet}
      {#snippet actions()}<Button href="/{d.slug}">Open its page</Button>{/snippet}
    </PageHeader>
    {#if d.problem}
      <Notice tone="error" title={d.problem.message}>
        {d.problem.hint}
        {#snippet actions()}{#if d.source}<Button
              size="sm"
              href="/admin/buckets/{d.source.bucket}?tab=connection">See the connection</Button
            >{/if}{/snippet}
      </Notice>
    {/if}
    <TabNav items={TABS} current={tab} label="Dataset" />
    {#key d.slug}
      {#if tab === "details"}
        <DetailsForm dataset={d} onsaved={load} />
        <div class="max-w-reading border-t border-line-soft pt-8">
          <Section title="Forget this dataset">
            <p class="text-muted">
              Igloo forgets its name, description and share links. The files stay in your bucket.
            </p>
            <div><Button onclick={() => (forgetting = true)}>Forget this dataset</Button></div>
          </Section>
        </div>
      {:else if tab === "sharing"}
        <SharePanel dataset={d} onsaved={load} />
      {:else}
        <UploadPanel dataset={d} />
      {/if}
    {/key}
    <ConfirmDialog
      bind:open={forgetting}
      title="Forget {d.title ?? d.slug}?"
      action="Forget it"
      onconfirm={async () => {
        await forgetDataset(d.slug);
        await goto("/admin");
      }}
    >
      <p>
        Its address stops working, and what you wrote about it is gone. No file is deleted: they all
        stay in your bucket, and you can add the folder again.
      </p>
    </ConfirmDialog>
  {/if}
{/if}
