<script lang="ts">
  import { slug as slugShape, type Suggestion } from "@igloo/api";
  import { Badge, Button, Loading, Notice, formatBytes, plural } from "@igloo/ui";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { createDataset, suggestFolders } from "$lib/api";
  import { explain } from "$lib/errors";
  import Problem from "./Problem.svelte";

  /** The folders of a bucket that look like datasets. Tick some, and each becomes one. */
  let { bucket }: { bucket: string } = $props();

  let folders = $state<Suggestion[] | null>(null);
  let partial = $state(false);
  let error = $state<unknown>(null);
  const names = new SvelteMap<string, string>();
  const ticked = new SvelteSet<string>();
  const refused = new SvelteMap<string, string>();
  let added = $state<string[]>([]);
  let adding = $state(false);

  async function load() {
    try {
      const answer = await suggestFolders(bucket);
      for (const s of answer.suggestions) if (!names.has(s.prefix)) names.set(s.prefix, s.slug);
      folders = answer.suggestions;
      partial = answer.partial;
      error = null;
    } catch (e) {
      error = e;
    }
  }
  $effect(() => {
    void load();
  });

  let free = $derived(folders?.filter((s) => !s.dataset) ?? []);
  let chosen = $derived(free.filter((s) => ticked.has(s.prefix)));

  function problem(prefix: string): string | null {
    const name = names.get(prefix) ?? "";
    const parsed = slugShape.safeParse(name);
    if (!parsed.success) return `${parsed.error.issues[0]!.message}.`;
    if (chosen.some((s) => s.prefix !== prefix && names.get(s.prefix) === name)) {
      return "Two folders can't have the same name.";
    }
    return refused.get(prefix) ?? null;
  }
  let ready = $derived(
    chosen.length > 0 && chosen.every((s) => refused.has(s.prefix) || !problem(s.prefix)),
  );

  function tick(prefix: string, on: boolean) {
    if (on) ticked.add(prefix);
    else ticked.delete(prefix);
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || adding) return;
    adding = true;
    refused.clear();
    const done: string[] = [];
    for (const { prefix } of chosen) {
      const slug = names.get(prefix)!;
      try {
        await createDataset({ slug, bucket, prefix });
        done.push(slug);
        ticked.delete(prefix);
      } catch (e) {
        const { message, hint } = explain(e);
        refused.set(prefix, [message, hint].filter(Boolean).join(" "));
      }
    }
    added = done;
    await load();
    adding = false;
  }
</script>

<div class="grid gap-5" data-testid="folders">
  {#if added.length > 0}
    <Notice tone="success" title="{plural(added.length, 'dataset')} added">
      <p>
        Only you can see {added.length === 1 ? "it" : "them"}. Open one to describe it, share it or
        make it public:
        {#each added as slug, i (slug)}{i > 0 ? ", " : " "}<a href="/admin/d/{slug}">{slug}</a
          >{/each}.
      </p>
    </Notice>
  {/if}
  <Problem {error} title="The folders can't be listed right now" />
  {#if !folders}
    {#if !error}<Loading label="Looking through the bucket…" />{/if}
  {:else if folders.length === 0}
    <p class="text-muted">
      No folder here looks like a dataset yet. You can still <a
        href="/admin/buckets/{bucket}?tab=browse">look through the bucket</a
      > and add any folder yourself.
    </p>
  {:else}
    <form class="grid gap-5" onsubmit={add}>
      <div class="overflow-hidden rounded-panel border border-line-soft">
        {#if free.length > 1}
          <label class="check border-b border-line-soft px-4 py-2.5 text-meta text-muted">
            <input
              type="checkbox"
              checked={chosen.length === free.length}
              indeterminate={chosen.length > 0 && chosen.length < free.length}
              onchange={(e) => free.forEach((s) => tick(s.prefix, e.currentTarget.checked))}
            /> Select all
          </label>
        {/if}
        <ul>
          {#each folders as s (s.prefix)}
            {const on = $derived(ticked.has(s.prefix))}
            {const label = $derived(s.prefix || "The whole bucket")}
            <li
              class="grid gap-x-6 gap-y-3 border-b border-line-soft px-4 py-3 last:border-b-0 sm:min-h-16 sm:grid-cols-[minmax(0,1fr)_16rem] sm:items-center {on
                ? 'bg-sunken/50'
                : ''}"
              data-folder={s.prefix}
            >
              <label class="check min-w-0 {s.dataset ? 'text-muted' : ''}">
                <input
                  type="checkbox"
                  checked={on || !!s.dataset}
                  disabled={!!s.dataset || adding}
                  onchange={(e) => tick(s.prefix, e.currentTarget.checked)}
                />
                <span class="grid min-w-0 gap-0.5">
                  <span class="break-all {s.prefix ? 'font-mono text-meta' : ''}">{label}</span>
                  <span class="data text-muted"
                    >{s.partial ? "over " : ""}{plural(s.files, "file")} · {formatBytes(s.bytes)}
                    {s.formats.length > 0 ? `· ${s.formats.join(", ")}` : ""}</span
                  >
                </span>
              </label>
              {#if s.dataset}
                <span class="flex items-center gap-3 text-meta max-sm:pl-6"
                  ><Badge>added</Badge><a href="/admin/d/{s.dataset}">{s.dataset}</a></span
                >
              {:else if on}
                {const wrong = $derived(problem(s.prefix))}
                <div class="grid gap-1 max-sm:pl-6">
                  <input
                    class="input data py-1.5!"
                    aria-label="Name for {label}"
                    aria-invalid={!!wrong}
                    value={names.get(s.prefix)}
                    oninput={(e) => {
                      names.set(s.prefix, e.currentTarget.value);
                      refused.delete(s.prefix);
                    }}
                    disabled={adding}
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck="false"
                  />
                  {#if wrong}<span role="alert" class="text-meta text-danger">{wrong}</span>
                  {:else}<span class="data break-all text-muted"
                      >{location.host}/{names.get(s.prefix)}</span
                    >{/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
      {#if partial}
        <p class="text-meta text-muted">
          This is a large bucket, so not every folder is here. <a
            href="/admin/buckets/{bucket}?tab=browse">Look through it</a
          > to add any other.
        </p>
      {/if}
      {#if free.length > 0}
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button type="submit" variant="primary" disabled={!ready || adding}
            >{adding
              ? "Adding…"
              : chosen.length === 0
                ? "Add datasets"
                : `Add ${plural(chosen.length, "dataset")}`}</Button
          >
          <span class="text-meta text-muted"
            >{chosen.length === 0
              ? "Tick the folders you want."
              : "They start private. You decide later what is public."}</span
          >
        </div>
      {/if}
    </form>
  {/if}
</div>
