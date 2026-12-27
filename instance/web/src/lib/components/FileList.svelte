<script lang="ts">
  import { untrack } from "svelte";
  import type { FileEntry, FileList } from "@igloo/api";
  import { Breadcrumbs, Button, CopyButton, Loading, formatBytes, formatDate } from "@igloo/ui";
  import Folder from "@lucide/svelte/icons/folder";
  import { listFiles, type Place } from "$lib/api";
  import { encodePath, previewable } from "$lib/text";
  import Problem from "./Problem.svelte";

  /** The files of a dataset, one folder at a time. */
  let { at, name, folder }: { at: Place; name: string; folder: string } = $props();

  let folders = $state<string[]>([]);
  let files = $state<FileEntry[]>([]);
  let cursor = $state<string>();
  let loading = $state(true);
  let error = $state<unknown>(null);

  async function load(reset: boolean) {
    const wanted = `${at.api} ${folder}`;
    loading = true;
    error = null;
    if (reset) {
      folders = [];
      files = [];
      cursor = undefined;
    }
    let page: FileList;
    try {
      page = await listFiles(at, { folder, cursor, limit: 200 });
      if (wanted !== `${at.api} ${folder}`) return;
      folders = [...folders, ...(page.folders ?? [])];
      files = [...files, ...page.files];
      cursor = page.cursor;
    } catch (e) {
      if (wanted === `${at.api} ${folder}`) error = e;
    }
    loading = false;
  }
  $effect(() => {
    void [at.api, folder];
    untrack(() => void load(true));
  });

  let crumbs = $derived.by(() => {
    const parts = folder.split("/").filter(Boolean);
    return [
      { label: name, href: `${at.path}?tab=files` },
      ...parts.map((label, i) => ({
        label,
        href: `${at.path}/${encodePath(parts.slice(0, i + 1).join("/"))}/`,
      })),
    ];
  });
  const address = (path: string) => `${at.path}/${encodePath(path)}`;
  const inside = (path: string) => path.slice(folder.length);
</script>

<div class="grid gap-4">
  {#if folder}<Breadcrumbs items={crumbs} />{/if}
  <Problem {error} title="These files can't be listed right now" />
  {#if folders.length + files.length > 0}
    <div class="table-scroll">
      <table class="table data-table">
        <caption class="sr-only">{folder ? `Files in ${folder}` : "Files"}</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col" class="num">Size</th>
            <th scope="col" class="max-sm:hidden">Changed</th>
            <th scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each folders as path (path)}
            <tr>
              <td colspan="4">
                <a href="{at.path}/{encodePath(path)}" class="inline-flex items-center gap-2">
                  <Folder size={14} aria-hidden="true" class="shrink-0" /><span class="break-all"
                    >{inside(path)}</span
                  ></a
                >
              </td>
            </tr>
          {/each}
          {#each files as f (f.path)}
            <tr data-file={f.path}>
              <td class="min-w-36 break-all"
                ><a href={address(f.path)} download title="Download">{inside(f.path)}</a></td
              >
              <td class="num">{formatBytes(f.size)}</td>
              <td class="nowrap text-muted max-sm:hidden">{formatDate(f.lastModified)}</td>
              <td class="num">
                <span class="inline-flex flex-wrap justify-end gap-x-4 gap-y-1">
                  {#if previewable(f.format)}<a
                      href="{at.path}?{new URLSearchParams({ tab: 'preview', file: f.path })}"
                      >preview<span class="sr-only"> {f.path}</span></a
                    >{/if}
                  <CopyButton
                    value={`${location.origin}${address(f.path)}`}
                    label="copy link"
                    what={f.path}
                  />
                </span>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if !loading && !error}
    <p class="text-muted">
      {folder ? "There is nothing in this folder." : "There are no files here yet."}
    </p>
  {/if}
  {#if loading}<Loading label="Listing files…" />
  {:else if cursor}<div><Button size="sm" onclick={() => load(false)}>Show more</Button></div>{/if}
</div>
