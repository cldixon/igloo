<script lang="ts">
  import { onMount } from "svelte";
  import { queryFiles } from "@igloo/query";
  import { FileTable, Loading, Notice, QueryPanel, formatBytes, hostOf, plural } from "@igloo/ui";
  import {
    fileUrl,
    loadManifest,
    usableLocations,
    type LoadedManifest,
    type VersionTarget,
  } from "./files.ts";

  /**
   * The latest version's files, or a SQL panel over them. Both start from the
   * manifest, which the browser reads from the dataset's own locations.
   */
  let { target, view }: { target: VersionTarget; view: "files" | "query" } = $props();

  const MAX_ROWS = 500;
  /** Each file becomes a table when the first query runs, so keep it to a few. */
  const MAX_TABLES = 25;
  const QUERYABLE = ["parquet", "csv", "tsv", "json", "jsonl"];

  let loaded = $state<LoadedManifest | null>(null);
  let failure = $state<string | null>(null);

  onMount(async () => {
    try {
      loaded = await loadManifest(target, usableLocations(target.locations, window.location.href));
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
  });

  let files = $derived(
    loaded?.manifest.files.map((f) => ({ ...f, url: fileUrl(loaded!.location, target, f) })) ?? [],
  );
  let total = $derived(files.reduce((sum, f) => sum + f.size, 0));
  let queryable = $derived(files.filter((f) => f.format && QUERYABLE.includes(f.format)));
  let tables = $derived(
    queryFiles(
      queryable.slice(0, MAX_TABLES),
      (path) => queryable.find((f) => f.path === path)!.url,
    ),
  );
</script>

{#if failure}
  <Notice tone="error" title="Couldn't read the file list">
    <p>{failure}</p>
    <p>
      This page reads files straight from where the owner keeps them. That place may be offline, or
      may not allow browsers. The igloo client can still load the dataset.
    </p>
  </Notice>
{:else if !loaded}
  <Loading label="Reading the file list from the owner…" />
{:else if view === "files"}
  <div class="grid gap-3">
    <FileTable files={files.slice(0, MAX_ROWS)} columns={["size", "rows", "format", "sha256"]}>
      {#snippet actions(f)}<a href={f.url} rel="nofollow noopener">download</a>{/snippet}
    </FileTable>
    <p class="data text-muted">
      {plural(files.length, "file")} · {formatBytes(
        total,
      )}{#if files.length > MAX_ROWS}{` · the first ${MAX_ROWS} shown`}{/if}
    </p>
    <p class="text-meta text-muted">
      Listed from {hostOf(loaded.location.url)}, and the list matches the hash in the owner's
      record. Downloads come straight from there and your browser doesn't check them; igloo does.
    </p>
  </div>
{:else if tables.length === 0}
  <Notice title="Nothing to query">
    None of the files are Parquet, CSV or JSON. The Files tab lists them.
  </Notice>
{:else}
  <div class="grid gap-3">
    <Notice title="Results here are not verified">
      Queries read parts of files straight from {hostOf(loaded.location.url)}, and those parts are
      not checked against the published hashes. To work with verified data, load it with igloo.
    </Notice>
    <QueryPanel files={tables} />
    {#if queryable.length > tables.length}
      <p class="text-meta text-muted">
        The first {tables.length} of {plural(queryable.length, "file")} are ready as tables.
      </p>
    {/if}
  </div>
{/if}
