<script lang="ts">
  import {
    Badge,
    Button,
    EmptyState,
    Loading,
    PageHeader,
    Section,
    Stat,
    StatusMark,
    Steps,
    formatBytes,
    hostOf,
    plural,
    timeAgo,
  } from "@igloo/ui";
  import type { Dataset } from "@igloo/shared";
  import { onMount } from "svelte";
  import { listDatasets } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import UploadsOff from "$lib/components/UploadsOff.svelte";
  import { instance } from "$lib/instance.svelte";
  import { canPublish, nameOf } from "$lib/text";

  let { data } = $props();
  let status = $derived(data.status);

  let datasets = $state<Dataset[] | null>(null);
  let error = $state<unknown>(null);
  let filter = $state("");
  let shown = $derived(
    datasets?.filter((d) =>
      `${d.slug} ${d.title ?? ""}`.toLowerCase().includes(filter.toLowerCase()),
    ) ?? [],
  );
  let limits = $derived(instance.detail?.limits);

  async function load() {
    try {
      datasets = (await listDatasets()).datasets;
      error = null;
    } catch (e) {
      error = e;
    }
  }
  onMount(() => {
    void load();
    // After a claim, datasets from an earlier instance come back in the background.
    const again = setTimeout(load, 4000);
    return () => clearTimeout(again);
  });

  let live = $derived(datasets?.filter((d) => d.state === "published") ?? []);
  const sum = (numbers: (number | undefined)[]) =>
    numbers.reduce<number>((a, b) => a + (b ?? 0), 0);
  const COLUMNS =
    "items-center gap-x-5 gap-y-2 px-5 grid-cols-[auto_auto_1fr] lg:grid-cols-[minmax(0,1fr)_14rem_8rem_8rem_5.5rem]";

  /** The parts of igloo a new owner has to tell apart. */
  let places = $derived([
    {
      label: "Your files",
      value: instance.detail ? instance.detail.storage.bucket : "your bucket",
      text: "Stay in storage you control. This instance hands them out.",
    },
    {
      label: "Your records",
      value: `@${nameOf(status.account!)}`,
      text: "Your account says what you published and where it is, so the names are yours.",
    },
    ...(status.mainSite
      ? [
          {
            label: "The network",
            value: hostOf(status.mainSite),
            href: status.mainSite,
            text: "Lists public datasets from every instance, once a new publisher has been looked at.",
          },
        ]
      : []),
  ]);

  const STATES = { draft: "not published", published: "published", unpublished: "unpublished" };
</script>

<svelte:head><title>Your datasets</title></svelte:head>

<div class="grid gap-8">
  <PageHeader
    title="Your datasets"
    description="Each one is a named set of files in your storage. Publish it, and people can load it by that name."
  >
    {#snippet meta()}
      {#if limits && canPublish(status)}
        {formatBytes(limits.usedBytes)} of {formatBytes(limits.quotaBytes)} used
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if canPublish(status)}<Button href="/admin/new" variant="primary">New dataset</Button>{/if}
    {/snippet}
  </PageHeader>
  <UploadsOff {status} />
  <Problem {error} title="Couldn't list your datasets" />

  {#if datasets === null}
    {#if !error}<Loading />{/if}
  {:else if datasets.length === 0}
    <EmptyState title="No datasets yet">
      Each time you publish a dataset, igloo keeps that version for good.
      {#snippet action()}{#if canPublish(status)}<Button href="/admin/new"
            >Make the first one</Button
          >{/if}{/snippet}
    </EmptyState>
    <Steps
      steps={[
        { title: "Name it", text: "People load it as your handle, a slash and this name." },
        { title: "Add files", text: "They go from this browser straight to your bucket." },
        { title: "Describe it", text: "A title, a licence and a README. All can wait." },
        {
          title: "Publish",
          text: "Your account gets a small public record that points to the files.",
        },
      ]}
    />
  {:else}
    {#if datasets.length > 10}
      <label class="grid max-w-form gap-1">
        <span class="text-meta">Filter</span>
        <input class="input" type="search" bind:value={filter} />
      </label>
    {/if}
    <div class="grid gap-3 sm:grid-cols-3">
      <Stat
        label="Datasets"
        value={String(datasets.length)}
        note="{live.length} published, {live.filter((d) => d.private).length} private"
      />
      <Stat
        label="Published data"
        value={formatBytes(sum(live.map((d) => d.latest?.record.bytes)))}
        note={plural(sum(live.map((d) => d.latest?.record.files)), "file")}
      />
      <Stat
        label="In preparation"
        value={String(datasets.filter((d) => d.draft).length)}
        note="not visible to anyone yet"
      />
    </div>
    <div class="overflow-hidden rounded-panel border border-line-soft border-t-3 border-t-second">
      <div
        class="{COLUMNS} hidden border-b border-line-soft py-3 eyebrow lg:grid"
        aria-hidden="true"
      >
        <span>Name</span><span>Latest version</span><span>Who can read it</span><span>Status</span>
        <span>Changed</span>
      </div>
      <ul>
        {#each shown as d (d.slug)}
          <li
            class="{COLUMNS} grid border-b border-line-soft py-4 last:border-b-0"
            data-dataset={d.slug}
          >
            <a
              href="/admin/d/{d.slug}"
              class="group grid min-w-0 text-fg no-underline max-lg:col-span-full"
            >
              <span class="font-medium break-words group-hover:underline">{d.title ?? d.slug}</span>
              {#if d.title}<span class="data break-all text-muted">{d.slug}</span>{/if}
            </a>
            <span class="data">
              {#if d.latest}v{d.latest.version} · {plural(d.latest.record.files, "file")} ·
                {formatBytes(d.latest.record.bytes)}{:else}<span class="text-muted">none yet</span
                >{/if}
            </span>
            <span><Badge>{d.private ? "private" : "public"}</Badge></span>
            <StatusMark
              status={d.state === "published" ? "live" : "dark"}
              label={STATES[d.state]}
            />
            <span class="data text-muted"
              >{timeAgo(d.updatedAt)}{timeAgo(d.updatedAt) === "now" ? "" : " ago"}</span
            >
            {#if d.draft && canPublish(status)}
              <span class="col-span-full text-meta text-muted"
                >Version {(d.latest?.version ?? 0) + 1} in preparation: {plural(
                  d.draft.files,
                  "file",
                )}{d.draft.failed ? `, ${d.draft.failed} failed` : ""}</span
              >
            {/if}
          </li>
        {:else}
          <li class="px-5 py-4 text-muted">Nothing matches "{filter}".</li>
        {/each}
      </ul>
    </div>
  {/if}

  <Section title="Where everything lives">
    <dl class="grid gap-x-10 gap-y-6 sm:grid-cols-3">
      {#each places as place (place.label)}
        <div class="grid content-start gap-1 border-t border-line-soft pt-4">
          <dt class="eyebrow">{place.label}</dt>
          <dd class="grid gap-1">
            {#if place.href}<a href={place.href} class="data break-all">{place.value}</a
              >{:else}<span class="data break-all">{place.value}</span>{/if}
            <span class="text-meta text-muted">{place.text}</span>
          </dd>
        </div>
      {/each}
    </dl>
  </Section>
</div>
