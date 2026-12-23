<script lang="ts">
  import { Button, Loading, formatBytes, plural } from "@igloo/ui";
  import type { BucketObject } from "@igloo/shared";
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { listBucket, registerFiles } from "$lib/api";
  import Problem from "./Problem.svelte";

  /** Look around in the bucket, and add a folder or single files from where they are. */
  let { slug, onadded }: { slug: string; onadded: () => Promise<void> } = $props();

  /** The server lists everything under a prefix, a page at a time. Folders are worked out here. */
  const PAGES_AT_ONCE = 5;
  const MAX_ROWS = 200;

  /** "" or ends in a slash. */
  let folder = $state("");
  let objects = $state.raw<BucketObject[]>([]);
  let cursor = $state<string | undefined>();
  let loading = $state(false);
  let adding = $state(false);
  let error = $state<unknown>(null);
  const chosen = new SvelteSet<string>();

  async function read(more = false) {
    const wanted = folder;
    loading = true;
    error = null;
    if (!more) {
      objects = [];
      cursor = undefined;
    }
    try {
      for (let page = 0; page < PAGES_AT_ONCE; page++) {
        const answer = await listBucket(wanted, cursor);
        if (wanted !== folder) return;
        objects = [...objects, ...answer.objects];
        cursor = answer.cursor;
        if (!cursor) break;
      }
    } catch (e) {
      if (wanted === folder) error = e;
    }
    loading = false;
  }
  onMount(() => read());

  function open(path: string) {
    folder = path;
    chosen.clear();
    void read();
  }

  let folders = $derived.by(() => {
    const found = new Map<string, { files: number; bytes: number }>();
    for (const { key, size } of objects) {
      const rest = key.slice(folder.length);
      const slash = rest.indexOf("/");
      if (slash < 0) continue;
      const name = rest.slice(0, slash + 1);
      const sum = found.get(name) ?? { files: 0, bytes: 0 };
      found.set(name, { files: sum.files + 1, bytes: sum.bytes + size });
    }
    return [...found];
  });
  let here = $derived(
    objects.filter((o) => !o.key.slice(folder.length).includes("/") && o.key !== folder),
  );
  let steps = $derived(
    folder
      .split("/")
      .slice(0, -1)
      .map((name, i, all) => ({ name, path: `${all.slice(0, i + 1).join("/")}/` })),
  );

  async function add(what: { prefix: string } | { keys: string[] }) {
    adding = true;
    error = null;
    try {
      await registerFiles(slug, what);
      await onadded();
    } catch (e) {
      error = e;
    }
    adding = false;
  }
</script>

<div class="grid gap-3 border border-line p-4" role="group" aria-label="Files in the bucket">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <p class="data break-all">
      <button type="button" class="underline underline-offset-2" onclick={() => open("")}
        >bucket</button
      >{#each steps as step, i (step.path)}{" / "}{#if i < steps.length - 1}<button
            type="button"
            class="underline underline-offset-2"
            onclick={() => open(step.path)}>{step.name}</button
          >{:else}<span>{step.name}</span>{/if}{/each}
    </p>
    {#if folder && objects.length > 0}
      <Button size="sm" variant="primary" disabled={adding} onclick={() => add({ prefix: folder })}
        >{adding ? "Adding…" : "Add everything in this folder"}</Button
      >
    {/if}
  </div>
  <Problem {error} />
  <ul class="max-h-96 overflow-y-auto border-t border-line-soft">
    {#each folders as [name, sum] (name)}
      <li class="flex items-baseline gap-3 border-b border-line-soft py-1.5 data">
        <button
          type="button"
          class="min-w-0 flex-1 text-left break-all underline underline-offset-2"
          onclick={() => open(folder + name)}>{name}</button
        >
        <span class="whitespace-nowrap text-muted"
          >{plural(sum.files, "file")}{cursor ? "+" : ""} · {formatBytes(sum.bytes)}</span
        >
      </li>
    {/each}
    {#each here.slice(0, MAX_ROWS) as o (o.key)}
      <li class="flex items-baseline gap-3 border-b border-line-soft py-1.5 data">
        <label class="check min-w-0 flex-1">
          <input
            type="checkbox"
            checked={chosen.has(o.key)}
            onchange={(e) =>
              e.currentTarget.checked ? chosen.add(o.key) : void chosen.delete(o.key)}
          />
          <span class="break-all">{o.key.slice(folder.length)}</span>
        </label>
        <span class="text-muted">{formatBytes(o.size)}</span>
      </li>
    {/each}
  </ul>
  {#if here.length > MAX_ROWS}<p class="text-meta text-muted">
      The first {MAX_ROWS} of {plural(here.length, "file")} here. To add them all, add the folder.
    </p>{/if}
  {#if loading}
    <Loading label="Reading the bucket…" />
  {:else if objects.length === 0 && !error && !cursor}
    <p class="text-meta text-muted">
      {folder ? "Nothing in this folder." : "The bucket has no files besides igloo's own."}
    </p>
  {:else if cursor}
    <div><Button size="sm" onclick={() => read(true)}>Read more of the bucket</Button></div>
  {/if}
  <div class="flex flex-wrap items-center gap-3">
    <Button
      size="sm"
      disabled={adding || chosen.size === 0}
      onclick={() => add({ keys: [...chosen] })}
      >{adding ? "Adding…" : `Add ${plural(chosen.size, "chosen file")}`}</Button
    >
    <span class="max-w-reading text-meta text-muted"
      >They stay where they are. Don't change or delete them afterwards: igloo checks every file
      against its hash, and a changed one no longer loads.</span
    >
  </div>
</div>
