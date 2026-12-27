<script lang="ts">
  import { page } from "$app/state";
  import type { DatasetDetail, FileEntry } from "@igloo/api";
  import { queryable, tables } from "@igloo/query";
  import {
    Badge,
    Band,
    Breadcrumbs,
    Button,
    EmptyState,
    Facts,
    Loading,
    Markdown,
    Notice,
    PageHeader,
    TabNav,
    formatBytes,
    plural,
    timeAgo,
    type TabItem,
  } from "@igloo/ui";
  import { listFiles, type Place } from "$lib/api";
  import { datasetSnippets, shareSnippets } from "$lib/snippets";
  import { encodePath, folderIn, previewable } from "$lib/text";
  import FileList from "./FileList.svelte";
  import PreviewTab from "./PreviewTab.svelte";
  import Problem from "./Problem.svelte";
  import QueryPanel from "./QueryPanel.svelte";
  import UseIt from "./UseIt.svelte";

  /** A dataset, at its own address or through a share link. */
  let {
    at,
    dataset: d,
    instance,
    owner,
    shared = false,
  }: {
    at: Place;
    dataset: DatasetDetail;
    instance: string;
    owner: boolean;
    shared?: boolean;
  } = $props();

  /** Enough of the files to choose a preview, name tables and write examples. */
  const SOME = 200;
  /** More tables than anyone reads through. */
  const MAX_TABLES = 50;
  let some = $derived(listFiles(at, { limit: SOME }));
  let readable = $state<FileEntry[]>([]);
  let any = $state<FileEntry>();
  $effect(() => {
    some.then(
      ({ files }) => {
        readable = files.filter((f) => queryable(f.format));
        any = files[0];
      },
      () => {},
    );
  });

  let title = $derived(d.title || d.slug);
  let folder = $derived(folderIn(page.url.pathname, at.path));
  let start = $derived(d.readme ? "readme" : "files");
  let tabs = $derived<TabItem[]>([
    ...(d.readme ? [{ id: "readme", label: "README", href: at.path }] : []),
    { id: "files", label: "Files", href: `${at.path}?tab=files`, count: d.stats?.files },
    { id: "preview", label: "Preview", href: `${at.path}?tab=preview` },
    { id: "query", label: "Query", href: `${at.path}?tab=query` },
  ]);
  let current = $derived(
    folder ? "files" : (tabs.find((t) => t.id === page.url.searchParams.get("tab"))?.id ?? start),
  );

  const address = (path: string) => `${page.url.origin}${at.path}/${encodePath(path)}`;
  /** Links in a README are to files beside it. */
  const beside = (path: string) => `${at.path}/${encodePath(path.replace(/^\/+/, ""))}`;
  let snippets = $derived(
    shared
      ? shareSnippets(`${page.url.origin}${at.path}`, readable[0], any)
      : datasetSnippets({
          origin: page.url.origin,
          slug: d.slug,
          public: d.public,
          file: readable[0],
          any,
        }),
  );
  let facts = $derived([
    ...(d.stats
      ? [
          {
            label: "Files",
            value: `${d.stats.partial ? "over " : ""}${d.stats.files.toLocaleString("en-US")}`,
          },
          { label: "Size", value: formatBytes(d.stats.bytes) },
          ...(d.stats.formats.length > 0
            ? [{ label: "Formats", value: d.stats.formats.join(" · ") }]
            : []),
          ...(d.stats.lastModified
            ? [{ label: "Last changed", value: timeAgo(d.stats.lastModified) }]
            : []),
        ]
      : []),
    { label: "Licence", value: d.license ?? "none given" },
  ]);
</script>

<svelte:head><title>{title}</title></svelte:head>

<Band aurora>
  <PageHeader {title} description={d.description}>
    {#snippet crumbs()}
      <Breadcrumbs
        items={shared
          ? [{ label: instance }, { label: d.slug }]
          : [{ label: instance, href: "/" }, { label: d.slug }]}
      />
    {/snippet}
    {#snippet status()}
      {#if shared}<Badge>shared link</Badge>{:else if !d.public}<Badge>private</Badge>{/if}
    {/snippet}
    {#snippet meta()}
      {#if d.tags.length > 0}
        <div class="flex flex-wrap gap-x-5 gap-y-1">
          {#each d.tags as tag (tag)}<span class="data">#{tag}</span>{/each}
        </div>
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if owner && !shared}<Button href="/admin/d/{d.slug}">Edit</Button>{/if}
      <span class="max-sm:hidden"><Button href="{at.path}?tab=files">See the files</Button></span>
      {#if readable.length > 0}
        <Button href="{at.path}?tab=query" variant="primary">Query in browser</Button>
      {/if}
    {/snippet}
  </PageHeader>
</Band>

<div class="grid gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
  <div class="grid gap-7">
    {#if shared}
      <Notice title="Someone shared this with you">
        {d.onlyFile
          ? "Anyone who has this link can open this one file until the link expires."
          : "Anyone who has this link can open this dataset until the link expires."}
      </Notice>
    {/if}
    {#if d.problem && current !== "files"}<Notice tone="error" title={d.problem.message}
        >{d.problem.hint}</Notice
      >{/if}

    <TabNav items={tabs} {current} label="Dataset" />

    {#if current === "readme"}
      <Markdown text={d.readme ?? ""} resolve={beside} />
    {:else if current === "files"}
      <FileList {at} name={d.slug} {folder} />
    {:else}
      {#await some}
        <Loading label="Looking at the files…" />
      {:then { files, cursor }}
        {const found = $derived(files.filter((f) => queryable(f.format)))}
        {const rows = $derived(files.filter((f) => previewable(f.format)).map((f) => f.path))}
        {const chosen = $derived(page.url.searchParams.get("file") ?? undefined)}
        {#if current === "preview" && (chosen || rows.length > 0)}
          <PreviewTab {at} files={rows} {chosen} />
        {:else if current === "query" && found.length > 0}
          <QueryPanel
            tables={tables(found.slice(0, MAX_TABLES), (path) => `${address(path)}?stream=1`)}
          />
          {#if cursor || found.length > MAX_TABLES}
            <p class="text-meta text-muted">
              This dataset has many files, so only {plural(
                Math.min(found.length, MAX_TABLES),
                "file",
              )} are named here. For any other, use its address: copy the link in Files.
            </p>
          {/if}
        {:else}
          <EmptyState title={current === "preview" ? "Nothing to preview" : "Nothing to query"}>
            {current === "preview"
              ? "None of these files are Parquet, CSV, TSV or JSON lines."
              : "None of these files are Parquet, CSV, TSV or JSON."}
          </EmptyState>
        {/if}
      {:catch error}
        <Problem {error} />
      {/await}
    {/if}
  </div>

  <aside class="grid gap-8">
    <UseIt {snippets} />
    <Facts {facts} />
  </aside>
</div>
