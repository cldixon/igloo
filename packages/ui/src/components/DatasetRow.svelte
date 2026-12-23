<script lang="ts">
  import Avatar from "./Avatar.svelte";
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
  } = $props();

  let split = $derived(name.lastIndexOf("/"));
  let facts = $derived(
    latest
      ? [
          `v${latest.version}`,
          latest.formats?.join(", ") || null,
          plural(latest.files, "file"),
          formatBytes(latest.bytes),
          latest.rows === undefined ? null : plural(latest.rows, "row"),
          license ?? "no licence",
        ]
      : ["no version yet"],
  );
</script>

<article class="grid gap-1 border-b border-line-soft py-3">
  <h3 class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-body">
    {#if avatar}<Avatar src={avatar} size={18} />{/if}
    <span class="min-w-0 break-all"
      >{#if ownerHref}<a href={ownerHref} class="text-muted">{name.slice(0, split)}</a>{:else}<span
          class="text-muted">{name.slice(0, split)}</span
        >{/if}<span class="text-muted">/</span><a {href} class="font-semibold"
        >{name.slice(split + 1)}</a
      ></span
    >
    <time class="text-meta font-normal text-muted" datetime={updatedAt} title={updatedAt}
      >{timeAgo(updatedAt)}</time
    >
  </h3>
  {#if title}<p class="font-medium break-words">{title}</p>{/if}
  {#if description}<p class="line-clamp-2 max-w-reading break-words">{description}</p>{/if}
  <p class="flex flex-wrap gap-x-3 gap-y-0.5 data text-muted">
    {#each facts.filter((f) => f !== null) as fact, i (i)}<span class="break-all">{fact}</span
      >{/each}
    {#each [...new Set(tags)] as t (t)}{#if tagHref}<a href={tagHref(t)}>#{t}</a>{:else}<span
          >#{t}</span
        >{/if}{/each}
  </p>
</article>
