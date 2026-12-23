<script lang="ts">
  import {
    EmptyState,
    MetaList,
    Notice,
    Section,
    TabNav,
    formatBytes,
    formatDateTime,
    plural,
  } from "@igloo/ui";
  import AdminAction from "$lib/AdminAction.svelte";
  import { datasetPath } from "$lib/paths.ts";

  let { data, form } = $props();
  let s = $derived(data.stats);
  const when = (ms: number | null) => (ms ? formatDateTime(new Date(ms).toISOString()) : "-");
  const review = (did: string) => `/admin?tab=${data.tab}&did=${encodeURIComponent(did)}`;
</script>

<svelte:head>
  <title>Admin · igloo</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="grid gap-6">
  <h1 class="text-page font-semibold">Admin</h1>
  {#if form && "problem" in form}<Notice tone="error">{form.problem}</Notice>{/if}
  {#if form && "done" in form}<Notice tone="success">Done, and logged.</Notice>{/if}
  {#if s.jetstream.tripped}
    <Notice tone="error" title="Jetstream was disconnected by its guard">
      {s.jetstream.tripped}. It stays off until the server restarts.
    </Notice>
  {/if}

  <TabNav
    label="Admin"
    current={data.tab}
    items={[
      {
        id: "publishers",
        label: "New publishers",
        href: "/admin",
        count: s.moderation.pending,
      },
      { id: "reports", label: "Reports", href: "?tab=reports", count: s.moderation.openReports },
      {
        id: "hidden",
        label: "Hidden and blocked",
        href: "?tab=hidden",
        count: s.moderation.hidden + s.moderation.blocked,
      },
      { id: "log", label: "Log", href: "?tab=log" },
      { id: "system", label: "System", href: "?tab=system" },
    ]}
  />

  {#if data.publisher}
    {@const p = data.publisher}
    <section class="grid gap-4 border border-line p-4">
      <div class="grid gap-1">
        <h2 class="text-title font-semibold">
          {p.owner?.displayName ?? p.owner?.handle ?? p.did}
        </h2>
        <p class="data break-all text-muted">
          {p.state} · {p.owner?.handle ? `@${p.owner.handle} · ` : ""}{p.did}{p.owner
            ? ` · ${p.owner.pds}`
            : ""}
        </p>
      </div>
      <div class="flex flex-wrap gap-4">
        {#if p.state === "pending"}
          <AdminAction action="approve" label="Approve" fields={{ did: p.did }} />
        {/if}
        {#if p.state === "blocked"}
          <AdminAction action="unblock" label="Unblock" fields={{ did: p.did }} />
        {:else}
          <AdminAction action="block" label="Block" fields={{ did: p.did }} reason="required" />
        {/if}
      </div>
      {#each p.datasets as d (d.slug)}
        <article class="grid gap-2 border-t border-line-soft pt-3">
          <h3 class="font-semibold break-words">
            <span class="data">{d.slug}</span>
            {d.record.title ?? ""}
          </h3>
          {#if d.record.description}<p class="max-w-reading break-words">
              {d.record.description}
            </p>{/if}
          {#if d.record.readme}
            <details>
              <summary class="text-meta">README, as written</summary>
              <pre class="max-h-80 overflow-auto bg-sunken p-3 data whitespace-pre-wrap">{d.record
                  .readme}</pre>
            </details>
          {/if}
          {#if d.hiddenReason !== null}
            <p class="text-meta text-muted">Hidden: {d.hiddenReason}</p>
            <AdminAction action="unhide" label="Unhide" fields={{ did: p.did, slug: d.slug }} />
          {:else}
            <AdminAction
              action="hide"
              label="Hide"
              fields={{ did: p.did, slug: d.slug }}
              reason="required"
            />
          {/if}
        </article>
      {:else}
        <p class="text-meta text-muted">Nothing indexed from this account.</p>
      {/each}
    </section>
  {/if}

  {#if data.tab === "publishers"}
    {#if data.pending.length === 0}
      <EmptyState title="Nobody is waiting" />
    {:else}
      <ul class="grid gap-4">
        {#each data.pending as p (p.did)}
          <li class="grid gap-1 border-b border-line-soft pb-4">
            <span
              ><a href={review(p.did)} class="font-semibold">{p.handle ?? p.did}</a>
              <span class="text-muted">
                {p.displayName ?? ""} · {plural(p.datasets, "dataset")} · since {when(
                  p.firstSeenAt,
                )}</span
              ></span
            >
            <span class="max-w-reading text-meta break-words">{p.titles.join(" · ")}</span>
          </li>
        {/each}
      </ul>
    {/if}
  {:else if data.tab === "reports"}
    {#if data.reports.length === 0}
      <EmptyState title="No open reports" />
    {:else}
      <ul class="grid gap-6">
        {#each data.reports as r (r.id)}
          <li class="grid gap-2 border-b border-line-soft pb-4">
            <span>
              <strong>{r.reason}</strong>:
              <a href={review(r.did)} class="data break-all"
                >{r.handle ?? r.did}{r.slug ? `/${r.slug}` : ""}</a
              >
              <span class="text-muted">· {when(r.at)}</span>
              {#if r.slug}<a href={datasetPath({ did: r.did, slug: r.slug })}>open</a>{/if}
            </span>
            {#if r.details}<p class="max-w-reading whitespace-pre-line break-words">
                {r.details}
              </p>{/if}
            {#if r.contact}<p class="text-meta text-muted">Contact: {r.contact}</p>{/if}
            <AdminAction action="close" label="Close report" fields={{ id: String(r.id) }} />
          </li>
        {/each}
      </ul>
    {/if}
  {:else if data.tab === "hidden"}
    <Section
      title="Hidden datasets"
      description="Hiding does not delete: the owner still has the files."
    >
      {#each data.hidden as h (`${h.did}/${h.slug}`)}
        <div class="grid gap-1 border-b border-line-soft pb-3">
          <span class="data break-all"><a href={review(h.did)}>{h.did}</a>/{h.slug}</span>
          <span class="text-meta text-muted">{when(h.at)} · {h.reason}</span>
          <AdminAction action="unhide" label="Unhide" fields={{ did: h.did, slug: h.slug }} />
        </div>
      {:else}
        <p class="text-meta text-muted">None.</p>
      {/each}
    </Section>
    <Section title="Blocked publishers">
      {#each data.blocked as b (b.did)}
        <div class="grid gap-1 border-b border-line-soft pb-3">
          <span class="data break-all"
            ><a href={review(b.did)}>{b.handle ?? b.did}</a> · {when(b.at)}</span
          >
          <AdminAction action="unblock" label="Unblock" fields={{ did: b.did }} />
        </div>
      {:else}
        <p class="text-meta text-muted">None.</p>
      {/each}
    </Section>
    <Section title="Block an account" description="Works before it has published anything, too.">
      <form method="get" class="flex max-w-reading gap-2">
        <input type="hidden" name="tab" value="hidden" />
        <input class="input data" name="did" placeholder="did:plc:…" aria-label="DID" required />
        <button type="submit" class="shrink-0 border border-line px-3">Review</button>
      </form>
    </Section>
  {:else if data.tab === "log"}
    {#if data.log.length === 0}
      <EmptyState title="Nothing yet" />
    {:else}
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr
              ><th scope="col">when</th><th scope="col">who</th><th scope="col">what</th><th
                scope="col">subject</th
              ><th scope="col">why</th></tr
            >
          </thead>
          <tbody>
            {#each data.log as l (l.id)}
              <tr>
                <td class="data nowrap">{when(l.at)}</td>
                <td class="data break-all">{l.actor}</td>
                <td class="nowrap">{l.action}</td>
                <td class="data break-all">{l.did ?? ""}{l.slug ? `/${l.slug}` : ""}</td>
                <td class="break-words">{l.reason}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  {:else}
    <Section title="Index">
      <MetaList
        rows={[
          { label: "Owners", value: String(s.index.owners) },
          { label: "Datasets", value: String(s.index.datasets) },
          { label: "Versions", value: String(s.index.versions) },
          { label: "Instances", value: String(s.index.instances) },
          { label: "Memory", value: formatBytes(s.memoryBytes) },
        ]}
      />
      <AdminAction action="rebuild" label="Check the whole network now" reason="none" />
    </Section>
    <Section title="Jetstream" description="Counts are since the server started.">
      <MetaList
        rows={[
          { label: "State", value: s.jetstream.tripped ?? s.jetstream.state },
          { label: "Asked for", value: s.jetstream.collections.join(", "), mono: true },
          { label: "Ceiling", value: `${s.jetstream.maxKbps} KB/s` },
          {
            label: "Received",
            value: `${s.jetstream.events} events, ${formatBytes(s.jetstream.bytes)}`,
          },
          { label: "Igloo records", value: String(s.jetstream.records) },
          { label: "Dropped", value: String(s.jetstream.dropped) },
          { label: "Connections", value: String(s.jetstream.connects) },
          { label: "Last event", value: s.jetstream.lastEventAt ?? "-", mono: true },
          { label: "Cursor", value: s.jetstream.cursor ?? "-", mono: true },
        ]}
      />
    </Section>
    <Section title="Jobs">
      <MetaList
        rows={[
          { label: "Waiting", value: String(s.jobs.queued) },
          { label: "Next", value: when(s.jobs.oldestDueAt) },
          { label: "Running", value: String(s.jobs.running) },
          { label: "Done", value: String(s.jobs.done) },
          { label: "Failed tries", value: String(s.jobs.failed) },
          { label: "Refused", value: String(s.jobs.refused) },
          { label: "Given up", value: String(s.jobs.dead) },
        ]}
      />
      {#each s.jobs.recentDead as j (`${j.kind} ${j.key}`)}
        <p class="data break-all text-muted">{when(j.at)} {j.kind} {j.key}: {j.error}</p>
      {/each}
    </Section>
  {/if}
</div>
