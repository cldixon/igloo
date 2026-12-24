<script lang="ts">
  import { page } from "$app/state";
  import { queryFiles } from "@igloo/query";
  import {
    Band,
    Breadcrumbs,
    Button,
    ColumnTable,
    CopyButton,
    EmptyState,
    Facts,
    FileTable,
    LoadSnippet,
    Markdown,
    Notice,
    PageHeader,
    QueryPanel,
    TabNav,
    formatBytes,
    formatDate,
    plural,
    type TabItem,
  } from "@igloo/ui";
  import { QUERYABLE } from "$lib/text";
  import VersionTable from "$lib/components/VersionTable.svelte";

  let { data } = $props();

  const MAX_ROWS = 500;
  /** Each file becomes a table when the first query runs, so keep it to a few. */
  const MAX_TABLES = 25;

  let d = $derived(data.dataset);
  let v = $derived(data.version.record);
  let name = $derived(`${data.handle ?? data.owner}/${d.name}`);
  /** The name that loads what is on this page. */
  let loads = $derived(data.isLatest ? name : `${name}@${v.version}`);

  const link = (changes: Record<string, string | null>) => {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    return `?${params}`;
  };
  let tabs = $derived<TabItem[]>([
    { id: "readme", label: "README", href: link({ tab: null }) },
    { id: "files", label: "Files", href: link({ tab: "files" }), count: v.files },
    { id: "columns", label: "Columns", href: link({ tab: "columns" }), count: v.columns?.length },
    { id: "query", label: "Query", href: link({ tab: "query" }) },
    {
      id: "versions",
      label: "Versions",
      href: link({ tab: "versions" }),
      count: data.versions.length,
    },
  ]);
  let asked = $derived(page.url.searchParams.get("tab"));
  let current = $derived(tabs.find((t) => t.id === asked)?.id ?? "readme");

  let queryable = $derived(data.files.filter((f) => QUERYABLE.includes(f.format ?? "")));
  let tables = $derived(
    queryFiles(queryable.slice(0, MAX_TABLES), (path) => {
      const { url } = queryable.find((f) => f.path === path)!;
      // DuckDB runs in a worker, where only a whole address means something. And it
      // reads in ranges, which must not each be sent on to the bucket.
      return `${new URL(url, location.href)}?stream=1`;
    }),
  );
</script>

<svelte:head><title>{d.title ?? d.name}</title></svelte:head>

<Band aurora>
  <PageHeader title={d.title ?? d.name} description={d.description}>
    {#snippet crumbs()}
      <Breadcrumbs items={[{ label: data.handle ?? data.owner, href: "/" }, { label: d.name }]} />
    {/snippet}
    {#snippet meta()}
      <div class="flex flex-wrap items-center gap-x-5 gap-y-1">
        <span>Published {formatDate(v.createdAt)}</span>
        {#each [...new Set(d.tags ?? [])] as tag (tag)}<span class="data">#{tag}</span>{/each}
      </div>
    {/snippet}
    {#snippet actions()}
      <Button href={link({ tab: "files" })}>See the files</Button>
      {#if queryable.length > 0}<Button href={link({ tab: "query" })} variant="primary"
          >Query in browser</Button
        >{/if}
    {/snippet}
  </PageHeader>
</Band>

<div class="grid gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
  <div class="grid gap-7">
    {#if !data.isLatest}
      <Notice title="This is version {v.version}, not the latest">
        <a href={link({ version: null })}>Go to version {data.versions[0]!.record.version}</a>
      </Notice>
    {/if}

    <TabNav items={tabs} {current} label="Dataset" />

    {#if current === "readme"}
      {#if d.readme}
        <Markdown text={d.readme} />
      {:else}
        <EmptyState title="No README">The owner hasn't written one.</EmptyState>
      {/if}
    {:else if current === "files"}
      <div class="grid gap-3">
        {#if v.note}<p class="max-w-reading break-words">
            <span class="text-muted">Note:</span>
            {v.note}
          </p>{/if}
        <FileTable
          files={data.files.slice(0, MAX_ROWS)}
          columns={["size", "rows", "format", "sha256"]}
          caption="Files of version {v.version}"
        />
        <p class="text-meta text-muted">
          {#if data.files.length > MAX_ROWS}The first {MAX_ROWS} of {plural(v.files, "file")}.{/if}
          Your browser doesn't check what it downloads. The igloo client checks every file against its
          published hash.
        </p>
      </div>
    {:else if current === "columns"}
      {#if v.columns?.length}
        <ColumnTable columns={v.columns} />
        <p class="text-meta text-muted">
          Across every file in this version, as measured from them.
        </p>
      {:else}
        <EmptyState title="No columns listed">
          This version doesn't say what columns its files have.
        </EmptyState>
      {/if}
    {:else if current === "query"}
      {#if tables.length === 0}
        <EmptyState title="Nothing to query">None of the files are Parquet, CSV or JSON.</EmptyState
        >
      {:else}
        <Notice title="Results here are not verified">
          Queries read parts of files, and parts can't be checked against the published hashes. To
          work with verified data, load it with igloo.
        </Notice>
        {#key data.version.pinned}<QueryPanel files={tables} />{/key}
        {#if queryable.length > tables.length}
          <p class="text-meta text-muted">
            The first {tables.length} of {plural(queryable.length, "file")} are ready as tables.
          </p>
        {/if}
      {/if}
    {:else}
      <VersionTable
        versions={data.versions}
        href={(n) => link({ version: String(n), tab: "files" })}
      />
    {/if}
  </div>

  <aside class="grid gap-6">
    <section class="grid gap-3">
      <h2 class="text-title font-semibold">Load it</h2>
      <LoadSnippet
        snippets={[
          { label: "Python", code: `import igloo\n\ndata = igloo.load("${loads}")` },
          { label: "Command line", code: `igloo get ${loads}` },
        ]}
      />
    </section>
    <Facts
      facts={[
        { label: "Licence", value: d.license ?? "none given" },
        { label: "Version", value: `${v.version}${data.isLatest ? "" : " (not the latest)"}` },
        { label: "Files", value: v.files.toLocaleString("en-US") },
        ...(v.formats?.length ? [{ label: "Format", value: v.formats.join(" · ") }] : []),
        { label: "Size", value: formatBytes(v.bytes) },
        ...(v.rows === undefined ? [] : [{ label: "Rows", value: v.rows.toLocaleString("en-US") }]),
      ]}
    />
    <section class="card grid gap-2">
      <div class="flex items-baseline justify-between gap-3">
        <h2 class="eyebrow">Pinned name</h2>
        <span class="text-meta"><CopyButton value={data.version.pinned} /></span>
      </div>
      <code class="data break-all">{data.version.pinned}</code>
      <p class="text-meta text-muted">Always means exactly these files, even after an update.</p>
    </section>
  </aside>
</div>
