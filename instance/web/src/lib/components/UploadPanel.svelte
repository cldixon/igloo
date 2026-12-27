<script lang="ts">
  import type { DatasetDetail } from "@igloo/api";
  import { Button, DropZone, EmptyState, Field, Progress, formatBytes, plural } from "@igloo/ui";
  import { uploadsOf } from "$lib/uploads.svelte";

  /** Add files to a dataset whose bucket allows it. */
  let { dataset: d }: { dataset: DatasetDetail } = $props();

  let queue = $derived(uploadsOf(d.slug));
  let folder = $state("");
  let prefix = $derived.by(() => {
    const path = folder.trim().replace(/^\/+|\/+$/g, "");
    return path && `${path}/`;
  });
  let done = $derived(queue.items.filter((i) => i.state === "done").length);
  const STATES = { waiting: "waiting", finishing: "finishing", done: "uploaded" };
</script>

{#if !d.writable}
  <EmptyState title="This bucket is read-only">
    Igloo doesn't send anything to it. If you want to add files from here, allow uploads for the
    bucket first.
    {#snippet action()}
      {#if d.source}<Button href="/admin/buckets/{d.source.bucket}?tab=connection"
          >Open the bucket's connection</Button
        >{/if}
    {/snippet}
  </EmptyState>
{:else}
  <div class="grid max-w-reading gap-6">
    <Field label="Into this folder" hint="Leave it empty to put files at the top of the dataset.">
      <input
        class="input data"
        name="folder"
        bind:value={folder}
        placeholder="2026/"
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
      />
    </Field>
    <DropZone
      onfiles={(files) => queue.add(files, prefix)}
      hint="They go straight from this browser to your bucket."
    />
    {#if queue.items.length > 0}
      <div class="grid gap-3">
        <p role="status" class="text-meta text-muted">
          {queue.active
            ? `Uploading. Keep this page open. ${done} of ${plural(queue.items.length, "file")} done.`
            : `${done} of ${plural(queue.items.length, "file")} uploaded.`}
        </p>
        <ul class="border-t border-line-soft">
          {#each queue.items as item (item.path)}
            <li
              class="grid gap-2 border-b border-line-soft py-3"
              data-upload={item.path}
              data-state={item.state}
            >
              <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span class="data break-all">{item.path}</span>
                <span class="data text-muted"
                  >{item.state === "sending"
                    ? `${formatBytes(item.sent)} of ${formatBytes(item.file.size)}`
                    : item.state === "failed"
                      ? ""
                      : STATES[item.state]}</span
                >
              </div>
              {#if item.state === "sending"}
                <Progress
                  value={item.file.size ? item.sent / item.file.size : 1}
                  label="Uploading {item.path}"
                />
              {/if}
              {#if item.error}<p class="text-meta text-danger">{item.error}</p>{/if}
              {#if item.state !== "done" && item.state !== "finishing"}
                <div class="flex gap-4 text-meta">
                  {#if item.state === "failed"}<button
                      type="button"
                      class="link"
                      onclick={() => queue.retry(item)}
                      >{item.exists ? "Replace it" : "Try again"}<span class="sr-only">
                        {item.path}</span
                      ></button
                    >{/if}
                  <button type="button" class="link" onclick={() => queue.cancel(item)}
                    >{item.state === "failed" ? "Leave it out" : "Cancel"}<span class="sr-only">
                      {item.path}</span
                    ></button
                  >
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>
{/if}
