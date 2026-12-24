<script lang="ts">
  import { Button, ColumnTable, Dialog, Field, formatBytes, plural } from "@igloo/ui";
  import type { DraftFile } from "@igloo/shared";
  import { editFile, removeFile } from "$lib/api";
  import type { Diff } from "$lib/diff";
  import { measurable, type measurerOf } from "$lib/measure.svelte";
  import Problem from "./Problem.svelte";

  /** The files of the version in preparation: what they are, and how each differs from before. */
  let {
    slug,
    files,
    diff,
    measurer,
    refresh,
  }: {
    slug: string;
    files: DraftFile[];
    /** Null when there is nothing to compare with. */
    diff: Diff | null;
    measurer: ReturnType<typeof measurerOf>;
    refresh: () => Promise<void>;
  } = $props();

  const PAGE = 200;
  let shown = $state(PAGE);
  let error = $state<unknown>(null);
  let removing = $state<string | null>(null);

  let looking = $state<DraftFile | null>(null);
  let renaming = $state<DraftFile | null>(null);
  let path = $state("");
  let renameError = $state<unknown>(null);
  let busy = $state(false);

  async function remove(file: DraftFile) {
    removing = file.id;
    error = null;
    try {
      await removeFile(slug, file.id);
      await refresh();
    } catch (e) {
      error = e;
    }
    removing = null;
  }

  async function rename(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    renameError = null;
    try {
      if (path.trim() !== renaming!.path) await editFile(slug, renaming!.id, { path: path.trim() });
      renaming = null;
      await refresh();
    } catch (e) {
      renameError = e;
    }
    busy = false;
  }

  /** What there is to say about a file besides its size. */
  function facts(f: DraftFile): string {
    if (f.status === "uploading") return "The upload was interrupted. Add this file again.";
    if (f.status === "processing") return "Being checked and hashed…";
    if (f.status === "failed") return f.error ?? "Something went wrong. Add this file again.";
    const columns = f.schema && plural(f.schema.length, "column");
    const rows = f.rows !== undefined && plural(f.rows, "row");
    if (columns || rows) return [rows, columns].filter(Boolean).join(" · ");
    const m = measurer.files.get(f.id);
    if (m?.state === "failed") return `Couldn't count rows and columns: ${m.error}`;
    if (m) return "Counting rows and columns in this browser…";
    return measurable(f) ? "Rows and columns not counted" : (f.format ?? "");
  }

  /** How the file differs from the latest version's, if it does. */
  function changed(f: DraftFile) {
    const change = diff?.changes.get(f.path);
    return change === "unchanged" ? undefined : change;
  }
</script>

<div class="grid gap-3">
  <Problem {error} />
  <ul class="border-t border-line">
    {#each files.slice(0, shown) as f (f.id)}
      <li
        class="grid gap-x-4 gap-y-0.5 border-b border-line-soft py-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        data-file={f.path}
        data-status={f.status}
        data-measured={f.schema ? "yes" : "no"}
      >
        <p class="data break-all">
          {f.path}
          {#if changed(f)}<span class="font-bold">({changed(f)})</span>{/if}
        </p>
        <p class="data text-muted sm:text-right">{formatBytes(f.size)}</p>
        <p
          class="text-meta break-words {f.status === 'failed' || f.status === 'uploading'
            ? 'font-semibold'
            : 'text-muted'}"
          role={f.status === "failed" ? "alert" : undefined}
        >
          {facts(f)}{f.key ? " · stays where it is in the bucket" : ""}
        </p>
        <p class="flex flex-wrap gap-x-3 text-meta sm:justify-end">
          {#if f.schema}<button
              type="button"
              class="underline underline-offset-2"
              onclick={() => (looking = f)}>Columns<span class="sr-only"> of {f.path}</span></button
            >{/if}
          {#if measurable(f) && (!measurer.files.has(f.id) || measurer.files.get(f.id)?.state === "failed")}<button
              type="button"
              class="underline underline-offset-2"
              onclick={() => measurer.start(f)}
              >Count rows<span class="sr-only"> of {f.path}</span></button
            >{/if}
          {#if f.status === "ready"}<button
              type="button"
              class="underline underline-offset-2"
              onclick={() => {
                renaming = f;
                path = f.path;
                renameError = null;
              }}>Rename<span class="sr-only"> {f.path}</span></button
            >{/if}
          <button
            type="button"
            class="underline underline-offset-2"
            disabled={removing === f.id}
            onclick={() => remove(f)}
            >{removing === f.id ? "Removing…" : "Remove"}<span class="sr-only">
              {f.path}</span
            ></button
          >
        </p>
      </li>
    {/each}
    {#each diff?.removed.slice(0, PAGE) ?? [] as f (f.path)}
      <li
        class="border-b border-line-soft py-2 text-muted"
        data-file={f.path}
        data-status="removed"
      >
        <p class="data break-all"><s>{f.path}</s> (removed)</p>
      </li>
    {/each}
  </ul>
  {#if files.length > shown}
    <div>
      <Button size="sm" onclick={() => (shown += PAGE)}
        >Show more ({(files.length - shown).toLocaleString("en-US")} left)</Button
      >
    </div>
  {/if}
</div>

<Dialog
  bind:open={() => looking !== null, (open) => !open && (looking = null)}
  title="Columns"
  description={looking?.path}
>
  <ColumnTable columns={looking?.schema ?? []} />
</Dialog>

<Dialog
  bind:open={() => renaming !== null, (open) => !open && (renaming = null)}
  title="Rename a file"
>
  <form class="grid gap-4" onsubmit={rename}>
    <Field label="Path" hint="Slashes make folders, as in 2026/flows.csv.">
      <input
        class="input data"
        name="path"
        bind:value={path}
        required
        autocomplete="off"
        spellcheck="false"
      />
    </Field>
    <Problem error={renameError} />
    <div class="flex justify-end gap-2">
      <Button onclick={() => (renaming = null)}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={busy}>Rename</Button>
    </div>
  </form>
</Dialog>
