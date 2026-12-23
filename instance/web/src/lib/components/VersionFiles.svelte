<script lang="ts">
  import {
    ColumnTable,
    CopyButton,
    FileTable,
    Loading,
    Section,
    formatDateTime,
    plural,
  } from "@igloo/ui";
  import type { Version } from "@igloo/shared";
  import { getVersion } from "$lib/api";
  import Problem from "./Problem.svelte";

  /** One published version: its note, files and columns. */
  let { slug, version }: { slug: string; version: Version } = $props();
  const MAX_ROWS = 500;
</script>

<div class="grid gap-6">
  <Section title="Version {version.version}">
    {#snippet actions()}<a href="?tab=versions">All versions</a>{/snippet}
    <p class="text-meta text-muted">Published {formatDateTime(version.record.createdAt)} UTC</p>
    {#if version.record.note}<p class="max-w-reading break-words">{version.record.note}</p>{/if}
    <p class="text-meta">
      <code class="data break-all">{version.pinned}</code>
      <CopyButton value={version.pinned} />
    </p>
    {#key version.version}
      {#await getVersion(slug, version.version)}
        <Loading label="Reading the file list…" />
      {:then { files }}
        <FileTable
          files={files.slice(0, MAX_ROWS)}
          columns={["size", "rows", "format", "sha256"]}
        />
        {#if files.length > MAX_ROWS}<p class="text-meta text-muted">
            The first {MAX_ROWS} of {plural(files.length, "file")}.
          </p>{/if}
      {:catch error}
        <Problem {error} title="Couldn't read the file list" />
      {/await}
    {/key}
  </Section>
  {#if version.record.columns?.length}
    <Section title="Columns"><ColumnTable columns={version.record.columns} /></Section>
  {/if}
</div>
