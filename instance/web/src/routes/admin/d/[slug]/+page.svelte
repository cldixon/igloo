<script lang="ts">
  import { page } from "$app/state";
  import {
    Badge,
    Breadcrumbs,
    Button,
    CopyButton,
    EmptyState,
    Loading,
    PageHeader,
    StatusMark,
    Stepper,
    TabNav,
    hostOf,
    type TabItem,
  } from "@igloo/ui";
  import type { DatasetDetail, Published } from "@igloo/shared";
  import type { ManifestFile } from "@igloo/lexicon";
  import { ApiError, getDataset, getVersion } from "$lib/api";
  import { diffFiles } from "$lib/diff";
  import DetailsForm from "$lib/components/DetailsForm.svelte";
  import FilesTab from "$lib/components/FilesTab.svelte";
  import LocationsTab from "$lib/components/LocationsTab.svelte";
  import ManageTab from "$lib/components/ManageTab.svelte";
  import MembersPanel from "$lib/components/MembersPanel.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import PublishDialog from "$lib/components/PublishDialog.svelte";
  import VersionTable from "$lib/components/VersionTable.svelte";
  import VersionFiles from "$lib/components/VersionFiles.svelte";
  import { measurerOf } from "$lib/measure.svelte";
  import { canPublish, nameOf } from "$lib/text";
  import { uploadsOf } from "$lib/uploads.svelte";

  let { data } = $props();
  let slug = $derived(page.params.slug!);
  let account = $derived(data.status.account!);

  let detail = $state.raw<DatasetDetail | null>(null);
  let latestFiles = $state.raw<ManifestFile[] | null>(null);
  let latestOf = "";
  let error = $state<unknown>(null);
  let published = $state<Published | null>(null);
  let publishing = $state(false);

  let uploads = $derived(uploadsOf(slug));
  let measurer = $derived(measurerOf(slug));

  /** Take what the server says now, and get the latest version's files when it is a new one. */
  function show(next: DatasetDetail) {
    detail = next;
    // The next version is under way: the news about the last one is old.
    if (next.draft) published = null;
    const { latest } = next.dataset;
    const key = latest ? `${slug} ${latest.manifest.sha256}` : "";
    if (key === latestOf) return;
    latestOf = key;
    latestFiles = null;
    if (!latest) return;
    getVersion(slug, latest.version).then(
      ({ files }) => latestOf === key && (latestFiles = files),
      (e) => {
        // Only the comparison needs them. Try again with the next refresh.
        latestOf = "";
        console.warn(e);
      },
    );
  }

  let asking: Promise<void> | null = null;
  let askAgain = false;
  /** One request at a time, however often files finish uploading. */
  async function refresh(): Promise<void> {
    if (asking) {
      askAgain = true;
      return asking;
    }
    const wanted = slug;
    asking = getDataset(wanted).then(
      (next) => {
        if (wanted !== slug) return;
        show(next);
        error = null;
      },
      (e) => {
        if (wanted === slug) error = e;
      },
    );
    await asking;
    asking = null;
    if (askAgain) {
      askAgain = false;
      await refresh();
    }
  }

  $effect(() => {
    void uploads.changes;
    void measurer.changes;
    void refresh();
  });
  $effect(() => {
    void slug;
    return () => {
      detail = null;
      published = null;
    };
  });
  let processing = $derived(detail?.draft?.files.some((f) => f.status === "processing") ?? false);
  $effect(() => {
    if (!processing) return;
    const timer = setInterval(refresh, 1500);
    return () => clearInterval(timer);
  });
  let mayPublish = $derived(canPublish(data.status));
  $effect(() => {
    if (mayPublish && detail?.draft) measurer.offer(detail.draft.files);
  });

  let d = $derived(detail?.dataset);
  let next = $derived((detail?.versions[0]?.version ?? 0) + 1);
  let files = $derived(detail?.draft?.files ?? []);
  let diff = $derived(diffFiles(files, latestFiles ?? []));
  let blocked = $derived(
    !detail?.draft || (files.length === 0 && uploads.items.length === 0)
      ? "Add at least one file first."
      : uploads.active
        ? "Files are still uploading."
        : uploads.items.length > 0
          ? "Some uploads failed. Retry or remove them first."
          : files.some((f) => f.status === "failed" || f.status === "uploading")
            ? "Some files aren't usable. Remove them, or add them again."
            : files.some((f) => f.status === "processing")
              ? "Files are still being checked."
              : null,
  );

  let tabs = $derived<TabItem[]>([
    { id: "files", label: "Files", href: "?" },
    { id: "details", label: "Details", href: "?tab=details" },
    ...(d?.private ? [{ id: "members", label: "Members", href: "?tab=members" }] : []),
    {
      id: "versions",
      label: "Versions",
      href: "?tab=versions",
      count: detail?.versions.length ?? 0,
    },
    { id: "locations", label: "Locations", href: "?tab=locations" },
    { id: "manage", label: "Manage", href: "?tab=manage" },
  ]);
  let asked = $derived(page.url.searchParams.get("tab"));
  let current = $derived(tabs.find((t) => t.id === asked)?.id ?? "files");
  let version = $derived(
    detail?.versions.find((v) => String(v.version) === page.url.searchParams.get("version")),
  );
  let name = $derived(`${nameOf(account)}/${slug}`);
  let publicHref = $derived(
    d?.state === "published" && !d.private
      ? `/d/${slug}${data.status.mode === "multi" ? `?owner=${encodeURIComponent(account.did)}` : ""}`
      : null,
  );
  const STATES = { draft: "not published", published: "published", unpublished: "unpublished" };
</script>

<svelte:head><title>{d?.title ?? slug}</title></svelte:head>

{#if !detail || !d}
  {#if error instanceof ApiError && error.status === 404}
    <EmptyState title="No dataset called {slug}">
      It may have been deleted, or belong to another account.
      {#snippet action()}<a href="/admin">Your datasets</a>{/snippet}
    </EmptyState>
  {:else if error}
    <Problem {error} />
  {:else}
    <Loading />
  {/if}
{:else}
  <div class="grid gap-8">
    <PageHeader title={d.title ?? slug}>
      {#snippet crumbs()}<Breadcrumbs
          items={[{ label: "datasets", href: "/admin" }, { label: slug }]}
        />{/snippet}
      {#snippet status()}
        <Badge strong={d.private}>{d.private ? "private" : "public"}</Badge>
        <StatusMark status={d.state === "published" ? "live" : "dark"} label={STATES[d.state]} />
      {/snippet}
      {#snippet meta()}
        <span class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span class="data break-all">{name}</span>
          <CopyButton value={name} label="copy name" />
          {#if publicHref}<a href={publicHref}>public page</a>{/if}
        </span>
      {/snippet}
      {#snippet actions()}
        {#if mayPublish && detail?.draft}
          <Button variant="primary" disabled={blocked !== null} onclick={() => (publishing = true)}
            >Publish version {next}</Button
          >
          {#if blocked}<p class="max-w-56 text-meta text-muted">{blocked}</p>{/if}
        {/if}
      {/snippet}
    </PageHeader>

    {#if d.state === "draft" && mayPublish}
      <Stepper
        steps={[
          { label: "name", state: "done" },
          {
            label: "files",
            href: "?",
            state: current === "files" ? "current" : files.length ? "done" : "todo",
          },
          {
            label: "describe",
            href: "?tab=details",
            state: current === "details" ? "current" : d.description || d.license ? "done" : "todo",
          },
          { label: "publish", state: "todo" },
        ]}
      />
    {/if}

    {#if published}
      <!-- The one place the network's own colors show in the console. -->
      <section data-theme="borealis" class="ground card relative overflow-hidden" role="status">
        <div class="aurora" aria-hidden="true"></div>
        <div class="relative grid gap-3">
          <h2 class="text-section font-semibold">Version {published.version} is published</h2>
          <p class="flex flex-wrap items-baseline gap-x-3 break-all">
            <span class="data">{published.name}</span>
            <CopyButton value={published.name} />
          </p>
          <p class="text-meta text-muted">
            {#if d.private}
              Only you and the people you add can load it.
              <a href="?tab=members">Choose who can read it</a>
            {:else if data.status.mainSite}
              Anyone can load it by that name now. It also appears on
              <a href={data.status.mainSite}>{hostOf(data.status.mainSite)}</a>, once a new
              publisher has been looked at there.
            {:else}
              Anyone can load it by that name now.
            {/if}
          </p>
          <p class="text-meta text-muted">
            The pinned name always means exactly these files:
            <CopyButton value={published.pinned} label="copy pinned name" />
          </p>
        </div>
      </section>
    {/if}
    <Problem {error} title="Couldn't refresh this page" />

    <TabNav items={tabs} {current} label="Dataset" />

    {#if current === "files"}
      <FilesTab
        {detail}
        status={data.status}
        {diff}
        {latestFiles}
        {uploads}
        {measurer}
        onchange={show}
        {refresh}
      />
    {:else if current === "details"}
      {#key slug}<DetailsForm {detail} status={data.status} onchange={show} />{/key}
    {:else if current === "members"}
      {#key d.state}<MembersPanel dataset={d} />{/key}
    {:else if current === "versions"}
      {#if version}
        <VersionFiles {slug} {version} />
      {:else if detail.versions.length > 0}
        <VersionTable versions={detail.versions} href={(n) => `?tab=versions&version=${n}`} />
      {:else}
        <EmptyState title="No versions yet">
          Each time you publish, a version is added here. It never changes after that.
        </EmptyState>
      {/if}
    {:else if current === "locations"}
      <LocationsTab dataset={d} status={data.status} {name} onchange={show} />
    {:else}
      <ManageTab dataset={d} status={data.status} onchange={show} {uploads} />
    {/if}
  </div>

  <PublishDialog
    bind:open={publishing}
    {detail}
    {next}
    {diff}
    {name}
    status={data.status}
    measuring={measurer.busy}
    onpublished={async (result) => {
      published = result;
      await refresh();
    }}
  />
{/if}
