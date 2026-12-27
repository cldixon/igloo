<script lang="ts">
  import type { CreatedShare, DatasetDetail, Share } from "@igloo/api";
  import {
    Button,
    CopyButton,
    Field,
    Loading,
    Notice,
    Section,
    formatDate,
    timeAgo,
  } from "@igloo/ui";
  import { createShare, listShares, revokeShare, updateDataset } from "$lib/api";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Problem from "./Problem.svelte";

  /** Who can see a dataset: only its owner, anyone, or whoever has a link. */
  let { dataset: d, onsaved }: { dataset: DatasetDetail; onsaved: () => Promise<void> } = $props();

  let switching = $state(false);
  /** What the question is about. The dataset has changed by the time the dialog closes. */
  let wasPublic = $state(false);

  let shares = $state<Share[] | null>(null);
  let error = $state<unknown>(null);
  // svelte-ignore state_referenced_locally
  listShares(d.slug).then(
    (answer) => (shares = answer.shares),
    (e) => (error = e),
  );

  let name = $state("");
  let days = $state("7");
  let path = $state("");
  let busy = $state(false);
  let createError = $state<unknown>(null);
  let made = $state<CreatedShare | null>(null);
  let revoking = $state<Share | null>(null);

  async function create(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    createError = null;
    try {
      made = await createShare(d.slug, {
        ...(name.trim() && { name: name.trim() }),
        ...(path.trim() && { path: path.trim() }),
        days: Number(days),
      });
      shares = [made.share, ...(shares ?? [])];
      name = "";
      path = "";
    } catch (e) {
      createError = e;
    }
    busy = false;
  }
  const over = (s: Share) => Date.parse(s.expiresAt) < Date.now();
</script>

<div class="grid max-w-reading gap-10">
  <Section title="Who can see it">
    <div class="card grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div class="grid gap-1">
        <p class="font-medium">{d.public ? "Anyone" : "Only you"}</p>
        <p class="text-meta text-muted">
          {d.public
            ? "It is on your front page, and anyone can open, query and download its files."
            : "Your access tokens that may read, and people with a share link, can open it too."}
        </p>
      </div>
      <Button
        onclick={() => {
          wasPublic = d.public;
          switching = true;
        }}>{d.public ? "Make it private" : "Make it public"}</Button
      >
    </div>
  </Section>

  <Section
    title="Share links"
    description={d.public
      ? "This dataset is public, so people don't need a link of their own."
      : "A link lets anyone who has it open this dataset until it expires, without an account."}
  >
    {#if made}
      <Notice tone="success" title="Copy the link now. It is shown only this once">
        <p class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <code class="data break-all" data-testid="share">{made.url}</code>
          <CopyButton value={made.url} label="copy link" />
        </p>
      </Notice>
    {/if}
    <Problem {error} />
    {#if shares === null}
      {#if !error}<Loading />{/if}
    {:else if shares.length > 0}
      <ul class="border-t border-line-soft">
        {#each shares as s (s.id)}
          <li
            class="flex items-center justify-between gap-4 border-b border-line-soft py-3"
            data-share={s.id}
          >
            <div class="grid min-w-0 gap-0.5">
              <p class="font-medium break-words">{s.name ?? "Unnamed link"}</p>
              {#if s.path}<p class="data break-all">only {s.path}</p>{/if}
              <p class="text-meta text-muted">
                {over(s) ? "Expired" : "Expires"}
                {formatDate(s.expiresAt)} · {s.lastUsedAt
                  ? `last used ${timeAgo(s.lastUsedAt)}`
                  : "not used yet"}
              </p>
            </div>
            <Button size="sm" onclick={() => (revoking = s)}
              >{over(s) ? "Remove" : "Revoke"}<span class="sr-only">
                {s.name ?? "link"}</span
              ></Button
            >
          </li>
        {/each}
      </ul>
    {/if}
    <form class="tile grid gap-5" onsubmit={create}>
      <div class="grid items-start gap-5 sm:grid-cols-[minmax(0,1fr)_11rem]">
        <Field label="Who is it for?" hint="Only you see this.">
          <input
            class="input"
            name="share-name"
            bind:value={name}
            maxlength="100"
            autocomplete="off"
            placeholder="Sam at the lab"
          />
        </Field>
        <Field label="It works for">
          <select class="input" name="days" bind:value={days}>
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
          </select>
        </Field>
      </div>
      <details>
        <summary class="text-meta text-muted hover:text-fg">Share only one file</summary>
        <div class="pt-4">
          <Field label="File" hint="Its path in this dataset. Leave it empty to share all of it.">
            <input
              class="input data"
              name="share-path"
              bind:value={path}
              placeholder="2026/may.parquet"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </Field>
        </div>
      </details>
      <Problem error={createError} />
      <div>
        <Button type="submit" variant="primary" disabled={busy}
          >{busy ? "Making it…" : "Make a link"}</Button
        >
      </div>
    </form>
  </Section>
</div>

<ConfirmDialog
  bind:open={switching}
  title={wasPublic ? "Make it private?" : "Make it public?"}
  action={wasPublic ? "Make it private" : "Make it public"}
  onconfirm={async () => {
    await updateDataset(d.slug, { public: !wasPublic });
    await onsaved();
  }}
>
  {#if wasPublic}
    <p>
      Only you, your tokens and people with a share link will be able to open it. Copies people have
      already downloaded stay with them.
    </p>
  {:else}
    <p>
      Anyone on the internet will be able to find, query and download
      {d.stats
        ? d.stats.files === 1
          ? "its one file"
          : `all ${d.stats.files.toLocaleString("en-US")} files`
        : "every file"}
      in it, and any file added to
      <span class="data break-all">{d.source?.prefix || "the bucket"}</span> later.
    </p>
    <p class="text-meta text-muted">You can make it private again at any time.</p>
  {/if}
</ConfirmDialog>
<ConfirmDialog
  bind:open={() => revoking !== null, (open) => !open && (revoking = null)}
  title="Revoke this link?"
  action="Revoke it"
  onconfirm={async () => {
    const { id } = revoking!;
    await revokeShare(id);
    shares = shares!.filter((s) => s.id !== id);
    if (made?.share.id === id) made = null;
  }}
>
  <p>
    The link{revoking?.name ? ` “${revoking.name}”` : ""} stops working at once. You can always make a
    new one.
  </p>
</ConfirmDialog>
