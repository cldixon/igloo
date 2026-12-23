<script lang="ts">
  import {
    Button,
    DropZone,
    FileTable,
    Loading,
    Notice,
    Progress,
    Section,
    formatBytes,
    plural,
  } from "@igloo/ui";
  import type { DatasetDetail, Status } from "@igloo/shared";
  import type { ManifestFile } from "@igloo/lexicon";
  import { startDraft, discardDraft } from "$lib/api";
  import { describeDiff, type Diff } from "$lib/diff";
  import type { measurerOf } from "$lib/measure.svelte";
  import { canPublish } from "$lib/text";
  import type { uploadsOf } from "$lib/uploads.svelte";
  import BucketPicker from "./BucketPicker.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import DraftTable from "./DraftTable.svelte";
  import Problem from "./Problem.svelte";
  import UploadsOff from "./UploadsOff.svelte";

  /** The next version's files, next to the latest version's, and the ways to add more. */
  let {
    detail,
    status,
    diff,
    latestFiles,
    uploads,
    measurer,
    onchange,
    refresh,
  }: {
    detail: DatasetDetail;
    status: Status;
    diff: Diff;
    latestFiles: ManifestFile[] | null;
    uploads: ReturnType<typeof uploadsOf>;
    measurer: ReturnType<typeof measurerOf>;
    onchange: (detail: DatasetDetail) => void;
    refresh: () => Promise<void>;
  } = $props();

  const MAX_ROWS = 500;
  let d = $derived(detail.dataset);
  let latest = $derived(d.latest);
  let mayPublish = $derived(canPublish(status));
  /** Uploads show in their own list until the server has them. */
  let inQueue = $derived(new Set(uploads.items.map((i) => i.path)));
  let files = $derived((detail.draft?.files ?? []).filter((f) => !inQueue.has(f.path)));

  let busy = $state(false);
  let error = $state<unknown>(null);
  let discarding = $state(false);
  let picking = $state(false);

  async function start(from: "latest" | "empty") {
    busy = true;
    error = null;
    try {
      onchange(await startDraft(d.slug, from));
    } catch (e) {
      error = e;
    }
    busy = false;
  }

  const WORDS = {
    waiting: "waiting",
    hashing: "reading",
    sending: "sending",
    finishing: "checking",
    failed: "failed",
  };
</script>

<div class="grid gap-8">
  <UploadsOff {status} />
  <Problem {error} />

  {#if mayPublish}
    <Section
      title={detail.draft
        ? `Version ${(detail.versions[0]?.version ?? 0) + 1}, in preparation`
        : "Next version"}
      description={detail.draft
        ? "Only you can see these files until you publish."
        : latest
          ? "Add files to start the next version. It begins with the latest version's files, and a file with the same path replaces the old one."
          : "Add files to begin."}
    >
      {#snippet actions()}
        {#if detail.draft && (d.state !== "draft" || files.length > 0)}
          <button
            type="button"
            class="underline underline-offset-2"
            onclick={() => (discarding = true)}>Discard</button
          >
        {:else if !detail.draft && latest}
          <button
            type="button"
            class="underline underline-offset-2"
            disabled={busy}
            onclick={() => start("latest")}>Start from version {latest.version}</button
          >
          <button
            type="button"
            class="underline underline-offset-2"
            disabled={busy}
            onclick={() => start("empty")}>Start empty</button
          >
        {/if}
      {/snippet}
      <DropZone
        onfiles={(picked) => uploads.add(picked)}
        hint="Any size. They go straight from this browser to the bucket."
      />
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-meta">
        <span class="text-muted">Already in the bucket?</span>
        <button
          type="button"
          class="underline underline-offset-2"
          aria-expanded={picking}
          onclick={() => (picking = !picking)}
          >{picking ? "Close the bucket" : "Choose files or a folder from it"}</button
        >
      </div>
      {#if picking}<BucketPicker
          slug={d.slug}
          onadded={async () => {
            picking = false;
            await refresh();
          }}
        />{/if}
    </Section>

    {#if uploads.items.length > 0}
      <Section title="Uploading">
        {#snippet actions()}
          <span class="text-muted">{formatBytes(uploads.sent)} of {formatBytes(uploads.bytes)}</span
          >
          <button
            type="button"
            class="underline underline-offset-2"
            onclick={() => uploads.cancelAll()}>Cancel all</button
          >
        {/snippet}
        <Progress value={uploads.bytes ? uploads.sent / uploads.bytes : 0} label="All uploads" />
        <ul class="border-t border-line-soft">
          {#each uploads.items.slice(0, 50) as item (item)}
            <li class="grid gap-1 border-b border-line-soft py-2" data-upload={item.path}>
              <div class="flex items-baseline gap-3">
                <span class="min-w-0 flex-1 data break-all">{item.path}</span>
                <span class="data whitespace-nowrap text-muted"
                  >{WORDS[item.state]}{item.state === "sending" && item.file.size
                    ? ` ${Math.floor((item.sent / item.file.size) * 100)}%`
                    : ""} · {formatBytes(item.file.size)}</span
                >
                <span class="flex gap-2 text-meta">
                  {#if item.state === "failed"}<button
                      type="button"
                      class="underline underline-offset-2"
                      onclick={() => uploads.retry(item)}
                      >Retry<span class="sr-only"> {item.path}</span></button
                    >{/if}
                  <button
                    type="button"
                    class="underline underline-offset-2"
                    onclick={() => uploads.cancel(item)}
                    >{item.state === "failed" ? "Remove" : "Cancel"}<span class="sr-only">
                      {item.path}</span
                    ></button
                  >
                </span>
              </div>
              {#if item.state === "sending" && item.file.size > 1024 * 1024}<Progress
                  value={item.sent / item.file.size}
                  label={item.path}
                />{/if}
              {#if item.error}<p class="text-meta font-semibold" role="alert">{item.error}</p>{/if}
            </li>
          {/each}
        </ul>
        {#if uploads.items.length > 50}<p class="text-meta text-muted">
            And {plural(uploads.items.length - 50, "more file")}.
          </p>{/if}
        <p class="text-meta text-muted">
          You can look at other pages of the console meanwhile, but keep this tab open.
        </p>
      </Section>
    {/if}

    {#if detail.draft && (files.length > 0 || diff.removed.length > 0)}
      <div class="grid gap-2">
        <p class="data text-muted" data-testid="diff">
          {plural(files.length, "file")} · {formatBytes(
            files.reduce((sum, f) => sum + f.size, 0),
          )}{#if latest && latestFiles && uploads.items.length === 0}{` · compared with version ${latest.version}: ${describeDiff(diff)}`}{/if}
        </p>
        <DraftTable
          slug={d.slug}
          {files}
          diff={latest && latestFiles ? diff : null}
          {measurer}
          {refresh}
        />
      </div>
    {:else if detail.draft && uploads.items.length === 0}
      <Notice>No files in this version yet.</Notice>
    {/if}
  {/if}

  {#if latest && !detail.draft}
    <Section title="Version {latest.version}, the latest">
      {#if latestFiles}
        <FileTable
          files={latestFiles.slice(0, MAX_ROWS)}
          columns={["size", "rows", "format", "sha256"]}
        />
        {#if latestFiles.length > MAX_ROWS}<p class="text-meta text-muted">
            The first {MAX_ROWS} of {plural(latestFiles.length, "file")}.
          </p>{/if}
      {:else}
        <Loading label="Reading the file list…" />
      {/if}
    </Section>
  {/if}
</div>

<ConfirmDialog
  bind:open={discarding}
  title="Discard the version in preparation?"
  action="Discard it"
  onconfirm={async () => {
    uploads.clear();
    onchange(await discardDraft(d.slug));
  }}
>
  <p>
    Files you uploaded for it are deleted. Files that were in the bucket already, and every
    published version, stay as they are.
  </p>
</ConfirmDialog>
