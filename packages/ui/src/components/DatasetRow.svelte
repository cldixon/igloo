<script lang="ts">
  import Avatar from "./Avatar.svelte";
  import Badge from "./Badge.svelte";
  import Button from "./Button.svelte";
  import { formatBytes, plural, timeAgo } from "../format.js";

  /**
   * One dataset in a list: its name, title, description, and a line of facts
   * about the latest version. Everything here came from its owner's record.
   */
  let {
    name,
    href,
    ownerHref,
    avatar,
    title,
    description,
    license,
    tags = [],
    tagHref,
    latest,
    updatedAt,
    filesHref,
    queryHref,
  }: {
    /** `<handle or DID>/<dataset>` */
    name: string;
    href: string;
    ownerHref?: string | null;
    avatar?: string | null;
    title?: string | null;
    description?: string | null;
    license?: string | null;
    tags?: string[];
    tagHref?: (tag: string) => string;
    latest?: {
      version: number;
      files: number;
      bytes: number;
      rows?: number;
      formats?: string[];
    } | null;
    updatedAt: string;
    /** Shortcuts to its files, and to SQL over them. */
    filesHref?: string | null;
    queryHref?: string | null;
  } = $props();

  let split = $derived(name.lastIndexOf("/"));
  let facts = $derived(
    latest
      ? [
          latest.formats?.join(" · ") || null,
          plural(latest.files, "file"),
          formatBytes(latest.bytes),
          latest.rows ? plural(latest.rows, "row") : null,
          license ?? "no licence",
        ]
      : ["no version yet"],
  );
</script>

<article
  class="grid gap-x-4 gap-y-3 border-b border-line-soft py-6 sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]"
>
  <div class="hidden sm:block"><Avatar src={avatar} name={name.slice(0, split)} size={44} /></div>
  <div class="grid min-w-0 gap-1.5">
    <p class="data break-all text-muted">
      {#if ownerHref}<a href={ownerHref} class="text-fg no-underline hover:underline"
          >{name.slice(0, split)}</a
        >{:else}<span class="text-fg">{name.slice(0, split)}</span>{/if}/{name.slice(split + 1)} ·
      <time datetime={updatedAt} title={updatedAt}>{timeAgo(updatedAt)}</time>
    </p>
    <h3 class="text-[1.375rem] leading-tight font-semibold tracking-[-0.02em] break-words">
      <a {href} class="text-fg no-underline hover:underline">{title || name.slice(split + 1)}</a>
    </h3>
    {#if description}<p class="line-clamp-2 max-w-reading break-words text-muted">
        {description}
      </p>{/if}
    <ul class="flex flex-wrap items-center gap-2 pt-1" aria-label="Facts">
      {#each facts.filter((f) => f !== null) as fact, i (i)}<li class="max-w-full">
          <Badge>{fact}</Badge>
        </li>{/each}
      {#each [...new Set(tags)] as t (t)}<li class="data text-muted">
          {#if tagHref}<a href={tagHref(t)}>#{t}</a>{:else}#{t}{/if}
        </li>{/each}
    </ul>
  </div>
  {#if filesHref || queryHref}
    <div class="flex items-end gap-2">
      {#if filesHref}<Button size="sm" href={filesHref}
          >Files<span class="sr-only"> of {title || name.slice(split + 1)}</span></Button
        >{/if}
      {#if queryHref}<Button size="sm" variant="primary" href={queryHref}
          >Query<span class="sr-only"> {title || name.slice(split + 1)}</span></Button
        >{/if}
    </div>
  {/if}
</article>
