<script lang="ts">
  import { untrack } from "svelte";
  import { slug as slugShape, type BucketObjects } from "@igloo/api";
  import { Breadcrumbs, Button, Field, Loading, formatBytes, formatDate } from "@igloo/ui";
  import Folder from "@lucide/svelte/icons/folder";
  import { goto } from "$app/navigation";
  import { browseBucket, createDataset } from "$lib/api";
  import { toSlug } from "$lib/text";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Problem from "./Problem.svelte";

  /** Everything in a bucket, one folder at a time, with a way to add any of it. */
  let { bucket, folder }: { bucket: string; folder: string } = $props();

  let folders = $state<string[]>([]);
  let files = $state<BucketObjects["files"]>([]);
  let cursor = $state<string>();
  let loading = $state(true);
  let error = $state<unknown>(null);

  async function load(reset: boolean) {
    const wanted = folder;
    loading = true;
    error = null;
    if (reset) {
      folders = [];
      files = [];
      cursor = undefined;
    }
    try {
      const page = await browseBucket(bucket, { folder, cursor });
      if (wanted !== folder) return;
      folders = [...folders, ...page.folders];
      files = [...files, ...page.files];
      cursor = page.cursor;
    } catch (e) {
      if (wanted === folder) error = e;
    }
    loading = false;
  }
  $effect(() => {
    void [bucket, folder];
    untrack(() => void load(true));
  });

  const at = (path: string) => `?${new URLSearchParams({ tab: "browse", folder: path })}`;
  let crumbs = $derived.by(() => {
    const parts = folder.split("/").filter(Boolean);
    return [
      { label: bucket, href: "?tab=browse" },
      ...parts.map((label, i) => ({ label, href: at(`${parts.slice(0, i + 1).join("/")}/`) })),
    ];
  });

  let adding = $state<string | null>(null);
  let name = $state("");
  let nameProblem = $derived.by(() => {
    const parsed = slugShape.safeParse(name);
    return parsed.success ? null : `${parsed.error.issues[0]!.message}.`;
  });

  function ask(prefix: string) {
    const last = prefix.split("/").filter(Boolean).pop() ?? bucket;
    name = toSlug(prefix.endsWith("/") ? last : last.replace(/\..*$/, ""));
    adding = prefix;
  }
  async function add() {
    if (nameProblem) throw new Error(nameProblem);
    await createDataset({ slug: name, bucket, prefix: adding! });
    await goto(`/admin/d/${name}`);
  }
</script>

<div class="grid gap-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <Breadcrumbs items={crumbs} />
    <Button size="sm" onclick={() => ask(folder)}
      >{folder ? "Add this folder" : "Add the whole bucket"}</Button
    >
  </div>
  <Problem {error} title="This folder can't be listed right now" />
  {#if folders.length + files.length > 0}
    <div class="table-scroll">
      <table class="table data-table">
        <caption class="sr-only">{folder ? `Files in ${folder}` : "Files in the bucket"}</caption>
        <thead>
          <tr>
            <th scope="col">Name</th><th scope="col" class="num">Size</th>
            <th scope="col" class="max-sm:hidden">Changed</th>
            <th scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each folders as path (path)}
            <tr>
              <td colspan="3">
                <a href={at(path)} class="inline-flex items-center gap-2"
                  ><Folder size={14} aria-hidden="true" class="shrink-0" /><span class="break-all"
                    >{path.slice(folder.length)}</span
                  ></a
                >
              </td>
              <td class="num"
                ><button type="button" class="link" onclick={() => ask(path)}
                  >add<span class="sr-only"> {path}</span></button
                ></td
              >
            </tr>
          {/each}
          {#each files as f (f.key)}
            <tr>
              <td class="min-w-36 break-all">{f.key.slice(folder.length)}</td>
              <td class="num">{formatBytes(f.size)}</td>
              <td class="nowrap text-muted max-sm:hidden">{formatDate(f.lastModified)}</td>
              <td class="num"
                ><button type="button" class="link" onclick={() => ask(f.key)}
                  >add<span class="sr-only"> {f.key}</span></button
                ></td
              >
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if !loading && !error}
    <p class="text-muted">There is nothing here.</p>
  {/if}
  {#if loading}<Loading label="Listing files…" />
  {:else if cursor}<div><Button size="sm" onclick={() => load(false)}>Show more</Button></div>{/if}
</div>

<ConfirmDialog
  bind:open={() => adding !== null, (open) => !open && (adding = null)}
  title="Add a dataset"
  action="Add it"
  onconfirm={add}
>
  <p class="text-muted">
    From <span class="data break-all text-fg">{adding || "the whole bucket"}</span>. It starts
    private, and the files stay where they are.
  </p>
  <Field label="Name" hint="Its address will be {location.host}/{name || '…'}" error={nameProblem}>
    <input
      class="input data"
      name="slug"
      bind:value={name}
      autocomplete="off"
      autocapitalize="none"
      spellcheck="false"
    />
  </Field>
</ConfirmDialog>
