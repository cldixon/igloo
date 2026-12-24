<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import {
    Band,
    Breadcrumbs,
    Button,
    ColumnTable,
    CopyButton,
    EmptyState,
    Facts,
    LoadSnippet,
    Markdown,
    MetaList,
    PageHeader,
    PersonLink,
    TabNav,
    formatBytes,
    formatDate,
    hostOf,
    shortHash,
    type TabItem,
  } from "@igloo/ui";
  import DatasetFiles from "$lib/DatasetFiles.svelte";
  import { canQuery, ownerPath, reportPath, searchPath } from "$lib/paths.ts";
  import { cliSnippet, pythonSnippet } from "$server/snippets.ts";

  let { data } = $props();
  let inBrowser = $state(false);
  onMount(() => (inBrowser = true));

  let d = $derived(data.dataset);
  let latest = $derived(data.record.latest);
  let columns = $derived(d.latest?.columns ?? []);
  let title = $derived(d.title ?? d.slug);
  const href = (tab: string) => (tab === "readme" ? page.url.pathname : `?tab=${tab}`);

  let tabs = $derived<TabItem[]>([
    { id: "readme", label: "README", href: href("readme") },
    { id: "files", label: "Files", href: href("files"), count: d.latest?.files },
    { id: "columns", label: "Columns", href: href("columns"), count: columns.length },
    { id: "query", label: "Query", href: href("query") },
    { id: "versions", label: "Versions", href: href("versions"), count: data.versions.length },
    { id: "locations", label: "Locations", href: href("locations"), count: d.locations.length },
  ]);
  let asked = $derived(page.url.searchParams.get("tab") ?? "readme");
  let current = $derived(tabs.some((t) => t.id === asked) ? asked : "readme");

  let target = $derived(
    latest && {
      did: d.did,
      slug: d.slug,
      version: latest.version,
      manifest: latest.manifest,
      locations: d.locations,
    },
  );
  let facts = $derived([
    { label: "Licence", value: d.license ?? "none given" },
    ...(d.latest
      ? [
          { label: "Version", value: String(d.latest.version) },
          { label: "Files", value: d.latest.files.toLocaleString("en-US") },
          ...(d.latest.formats?.length
            ? [{ label: "Format", value: d.latest.formats.join(" · ") }]
            : []),
          { label: "Size", value: formatBytes(d.latest.bytes) },
          ...(d.latest.rows === undefined
            ? []
            : [{ label: "Rows", value: d.latest.rows.toLocaleString("en-US") }]),
        ]
      : []),
    ...(d.locations[0]
      ? [
          {
            label: "Hosted on",
            value: hostOf(d.locations[0].url),
            // A gate is an igloo with pages of its own. Bare storage has nothing to visit.
            href: d.locations[0].type === "gate" ? d.locations[0].url : null,
          },
        ]
      : []),
  ]);
  const KINDS = { https: "public storage", gate: "the owner's igloo" };
</script>

{#snippet plainReadme()}
  <pre class="whitespace-pre-wrap break-words">{data.record.readme}</pre>
{/snippet}

<svelte:head>
  <title>{title} · {d.name} · igloo</title>
  <meta property="og:title" content={title} />
  {#if d.description}
    <meta name="description" content={d.description.slice(0, 300)} />
    <meta property="og:description" content={d.description.slice(0, 300)} />
  {/if}
</svelte:head>

<Band aurora>
  <PageHeader {title} description={d.description}>
    {#snippet crumbs()}
      <Breadcrumbs items={[{ label: d.handle ?? d.did, href: ownerPath(d) }, { label: d.slug }]} />
    {/snippet}
    {#snippet meta()}
      <div class="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1">
        <PersonLink
          person={{
            did: d.did,
            handle: d.handle ?? null,
            displayName: data.owner.displayName,
            avatar: data.owner.avatar,
            href: ownerPath(d),
          }}
          name
        />
        {#if d.latest}<span>Updated {formatDate(d.latest.createdAt)}</span>{/if}
        {#each [...new Set(d.tags ?? [])] as tag (tag)}<a
            href={searchPath({ tag })}
            class="data text-muted">#{tag}</a
          >{/each}
      </div>
    {/snippet}
    {#snippet actions()}
      {#if latest}
        <Button href={href("files")}>See the files</Button>
        {#if canQuery(d)}<Button href={href("query")} variant="primary">Query in browser</Button
          >{/if}
      {/if}
    {/snippet}
  </PageHeader>
</Band>

<div class="grid gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
  <div class="grid gap-7">
    <TabNav items={tabs} {current} label="Dataset" />

    {#if current === "readme"}
      {#if data.record.readme}
        <!-- Hostile Markdown can take a few hundred milliseconds. On the server that would hold up
        everyone, so there it stays text, and only a reader's own browser formats it. -->
        {#if inBrowser}
          <svelte:boundary>
            <Markdown text={data.record.readme} />
            {#snippet failed()}{@render plainReadme()}{/snippet}
          </svelte:boundary>
        {:else}
          {@render plainReadme()}
        {/if}
      {:else}
        <EmptyState title="No README">The owner hasn't written one.</EmptyState>
      {/if}
    {:else if (current === "files" || current === "query") && !target}
      <EmptyState title="No version yet">Files appear with the first version.</EmptyState>
    {:else if current === "files" || current === "query"}
      {#key `${current} ${target!.manifest.sha256}`}
        <DatasetFiles target={target!} view={current} />
      {/key}
    {:else if current === "columns"}
      {#if columns.length > 0}
        <div class="grid gap-3">
          <ColumnTable {columns} href={(column) => searchPath({ column })} />
          <p class="text-meta text-muted">
            Across every file in the latest version, up to 200 columns, as measured by whoever
            published it.
          </p>
        </div>
      {:else}
        <EmptyState title="No columns listed">
          The latest version doesn't say what columns its files have.
        </EmptyState>
      {/if}
    {:else if current === "versions"}
      {#if data.versions.length === 0}
        <EmptyState title="No versions indexed yet" />
      {:else}
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th scope="col">version</th>
                <th scope="col">published</th>
                <th scope="col" class="num">files</th>
                <th scope="col" class="num">size</th>
                <th scope="col" class="num">rows</th>
                <th scope="col">manifest</th>
                <th scope="col">note</th>
              </tr>
            </thead>
            <tbody>
              {#each data.versions as v (v.version)}
                <tr>
                  <td class="data">{v.version}{v.version === latest?.version ? " (latest)" : ""}</td
                  >
                  <td class="data nowrap">{formatDate(v.createdAt)}</td>
                  <td class="num data">{v.files}</td>
                  <td class="num data">{formatBytes(v.bytes)}</td>
                  <td class="num data">{v.rows?.toLocaleString("en-US") ?? "-"}</td>
                  <td class="data nowrap" title={v.manifest.sha256}
                    >{shortHash(v.manifest.sha256)}</td
                  >
                  <td class="min-w-40 break-words">{v.note ?? ""}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {:else}
      <div class="grid gap-3">
        <MetaList
          rows={d.locations.map((l, i) => ({
            label: `${i + 1}. ${KINDS[l.type]}`,
            value: l.url,
            mono: true,
          }))}
        />
        <p class="max-w-reading text-meta text-muted">
          Where the owner says the files are, in the order igloo tries them. Wherever the bytes come
          from, igloo checks them against the published hashes.
        </p>
        <p class="data break-all text-muted">
          <a href="https://pdsls.dev/at://{d.did}/{data.record.$type}/{d.slug}" rel="noopener"
            >the owner's record ↗</a
          >
        </p>
      </div>
    {/if}
  </div>

  <aside class="grid gap-6">
    {#if latest}
      <section class="grid gap-3">
        <h2 class="text-title font-semibold">Load it</h2>
        <LoadSnippet
          snippets={[
            { label: "Python", code: pythonSnippet(d.name) },
            { label: "Command line", code: cliSnippet(d.name) },
          ]}
        />
      </section>
    {/if}
    <Facts {facts} />
    {#if d.pinned}
      <section class="card grid gap-2">
        <div class="flex items-baseline justify-between gap-3">
          <h2 class="eyebrow">Pinned name</h2>
          <span class="text-meta"><CopyButton value={d.pinned} /></span>
        </div>
        <code class="data break-all">{d.pinned}</code>
        <p class="text-meta text-muted">Always means exactly these files, even after an update.</p>
      </section>
    {/if}
    <p class="text-meta text-muted">
      Everything on this page was written by the publisher, not by Igloo.
      <a href={reportPath(d.did, d.slug)}>Report this dataset</a>
    </p>
  </aside>
</div>
