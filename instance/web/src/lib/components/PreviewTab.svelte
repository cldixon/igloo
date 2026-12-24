<script lang="ts">
  import { goto } from "$app/navigation";
  import type { Preview } from "@igloo/api";
  import { cell, moment } from "@igloo/query";
  import { Field, Loading, plural } from "@igloo/ui";
  import { getPreview, type Place } from "$lib/api";
  import Problem from "./Problem.svelte";

  /** The columns and first rows of one file. */
  let { at, files, chosen }: { at: Place; files: string[]; chosen?: string } = $props();

  let path = $derived(chosen ?? files[0]!);
  let options = $derived(files.includes(path) ? files : [path, ...files]);
  let answer = $derived(getPreview(at, path));

  const about = (p: Preview) =>
    [
      plural(p.columns.length, "column"),
      p.rowCount === undefined ? null : plural(p.rowCount, "row"),
      p.format,
    ]
      .filter(Boolean)
      .join(" · ");
</script>

<div class="grid gap-5">
  <div class="max-w-reading">
    <Field label="File">
      <select
        class="input data"
        value={path}
        onchange={(e) =>
          goto(
            `${at.path}?${new URLSearchParams({ tab: "preview", file: e.currentTarget.value })}`,
            {
              noScroll: true,
              keepFocus: true,
              replaceState: true,
            },
          )}
      >
        {#each options as file (file)}<option value={file}>{file}</option>{/each}
      </select>
    </Field>
  </div>
  {#await answer}
    <Loading label="Reading the first rows…" />
  {:then p}
    <div class="grid gap-3">
      <p class="data text-muted">{about(p)}</p>
      <div class="table-scroll" tabindex="-1">
        <table class="table data-table">
          <caption class="sr-only">First rows of {p.path}</caption>
          <thead>
            <tr>
              {#each p.columns as c, i (i)}
                <th scope="col" class="normal-case! tracking-normal!">
                  <span class="block text-data text-fg">{c.name}</span>{c.type}
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each p.rows as row, i (i)}
              <tr>
                {#each row as value, j (j)}
                  <td class="max-w-80 truncate {value === null ? 'text-muted' : ''}"
                    >{p.columns[j]?.type.toLowerCase().startsWith("timestamp")
                      ? moment(cell(value))
                      : cell(value)}</td
                  >
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <p class="text-meta text-muted">
        {p.rows.length === 0
          ? "This file has no rows."
          : p.rows.length === 1
            ? "This is the first row."
            : `These are the first ${p.rows.length} rows.`}
        {#if p.sampled}The types come from the start of the file, not all of it, so a later row may
          not fit them.{/if}
      </p>
    </div>
  {:catch error}
    <Problem {error} title="This file can't be previewed" />
  {/await}
</div>
