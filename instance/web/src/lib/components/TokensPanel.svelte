<script lang="ts">
  import {
    Button,
    CopyButton,
    Field,
    Loading,
    LoadSnippet,
    Notice,
    Section,
    formatDate,
    timeAgo,
  } from "@igloo/ui";
  import type { Status, Token, TokenAction } from "@igloo/shared";
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { createToken, listDatasets, listTokens, revokeToken } from "$lib/api";
  import { nameOf, slugProblem } from "$lib/text";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Problem from "./Problem.svelte";

  /** Tokens let the igloo command and scheduled jobs publish as the owner. */
  let { status }: { status: Status } = $props();

  let tokens = $state<Token[] | null>(null);
  let slugs = $state<string[]>([]);
  let error = $state<unknown>(null);

  let name = $state("");
  let all = $state(true);
  const chosen = new SvelteSet<string>();
  let others = $state("");
  const actions = new SvelteSet<TokenAction>(["publish"]);
  let days = $state("90");
  let busy = $state(false);
  let createError = $state<unknown>(null);
  let made = $state<{ secret: string; token: Token } | null>(null);
  let revoking = $state<Token | null>(null);

  onMount(async () => {
    try {
      const [t, d] = await Promise.all([listTokens(), listDatasets()]);
      tokens = t.tokens;
      slugs = d.datasets.map((x) => x.slug);
    } catch (e) {
      error = e;
    }
  });

  let named = $derived(others.split(/[\s,]+/).filter(Boolean));
  let badName = $derived(named.find((s) => slugProblem(s)));
  let datasets = $derived(all ? ["*"] : [...new Set([...chosen, ...named])]);
  let problem = $derived(
    badName
      ? `"${badName}" can't be a dataset's name. ${slugProblem(badName)}`
      : datasets.length === 0
        ? "Choose at least one dataset."
        : actions.size === 0
          ? "Choose at least one thing it may do."
          : null,
  );

  const ACTIONS: { id: TokenAction; label: string; hint: string }[] = [
    {
      id: "publish",
      label: "Publish",
      hint: "upload files, publish versions, change descriptions",
    },
    { id: "share", label: "Share", hint: "add and remove people on private datasets" },
    { id: "read", label: "List", hint: "see your datasets and versions, private ones too" },
  ];

  async function create(event: SubmitEvent) {
    event.preventDefault();
    if (problem) return;
    busy = true;
    createError = null;
    try {
      made = await createToken({
        name: name.trim(),
        datasets,
        actions: [...actions],
        ...(days && {
          expiresAt: new Date(Date.now() + Number(days) * 24 * 60 * 60 * 1000).toISOString(),
        }),
      });
      tokens = [made.token, ...(tokens ?? [])];
      name = "";
    } catch (e) {
      createError = e;
    }
    busy = false;
  }

  async function revoke(token: Token) {
    await revokeToken(token.id);
    tokens = tokens!.filter((t) => t.id !== token.id);
    if (made?.token.id === token.id) made = null;
  }

  const workflow = (token: Token) => {
    const dataset = token.datasets[0] === "*" ? "my-dataset" : token.datasets[0];
    return `name: Publish data
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * *"
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      # First install the igloo command: https://github.com/cldixon/igloo
      - run: igloo publish ./data --as ${nameOf(status.account!)}/${dataset}
        env:
          IGLOO_INSTANCE: ${status.url}
          IGLOO_TOKEN: \${{ secrets.IGLOO_TOKEN }}`;
  };
  const expired = (t: Token) => !!t.expiresAt && Date.parse(t.expiresAt) < Date.now();
</script>

<div class="grid gap-8">
  {#if made}
    <Section title="Your new token">
      <Notice tone="success" title="Copy it now: it is shown only this once">
        <p class="flex flex-wrap items-baseline gap-x-3">
          <code class="data break-all" data-testid="secret">{made.secret}</code>
          <CopyButton value={made.secret} label="copy token" />
        </p>
        <p>
          Keep it like a password. Whoever has it can {made.token.actions
            .map((a) => ACTIONS.find((x) => x.id === a)!.label.toLowerCase())
            .join(", ")} as you, here.
        </p>
      </Notice>
      <p class="max-w-reading text-meta">
        To publish from GitHub Actions, save the token as a repository secret called
        <code>IGLOO_TOKEN</code>, and add this as <code>.github/workflows/publish-data.yml</code>:
      </p>
      <div class="max-w-reading">
        <LoadSnippet
          snippets={[
            { label: "GitHub Actions", code: workflow(made.token) },
            {
              label: "On your own computer",
              code: `igloo login --instance ${status.url} --token-stdin`,
            },
          ]}
        />
      </div>
      <div><Button onclick={() => (made = null)}>I've copied it</Button></div>
    </Section>
  {/if}

  <Section
    title="Tokens"
    description="A token lets the igloo command, or a scheduled job, publish for you without signing in."
  >
    <Problem {error} />
    {#if tokens === null}
      {#if !error}<Loading />{/if}
    {:else if tokens.length === 0}
      <p class="text-muted">None yet.</p>
    {:else}
      <ul class="border-t border-line-soft">
        {#each tokens as t (t.id)}
          <li
            class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-soft py-2"
            data-token={t.name}
          >
            <div class="grid min-w-0 gap-0.5">
              <p>
                <span class="font-semibold break-words">{t.name}</span>
                <span class="data text-muted">{t.prefix}…</span>
              </p>
              <p class="text-meta break-words text-muted">
                {t.actions
                  .map((a) => ACTIONS.find((x) => x.id === a)?.label.toLowerCase() ?? a)
                  .join(", ")} · {t.datasets[0] === "*" ? "every dataset" : t.datasets.join(", ")}
              </p>
              <p class="text-meta {expired(t) ? 'font-semibold' : 'text-muted'}">
                {t.expiresAt
                  ? `${expired(t) ? "expired" : "expires"} ${formatDate(t.expiresAt)}`
                  : "never expires"} · {t.lastUsedAt
                  ? `last used ${timeAgo(t.lastUsedAt)}${timeAgo(t.lastUsedAt) === "now" ? "" : " ago"}`
                  : "not used yet"}
              </p>
            </div>
            <Button size="sm" onclick={() => (revoking = t)}
              >Revoke<span class="sr-only"> {t.name}</span></Button
            >
          </li>
        {/each}
      </ul>
    {/if}
  </Section>

  <Section title="New token">
    <form class="grid max-w-reading gap-5" onsubmit={create}>
      <Field label="Name" hint="To recognise it later, such as nightly export.">
        <input
          class="input"
          name="token-name"
          bind:value={name}
          maxlength="100"
          required
          autocomplete="off"
        />
      </Field>
      <fieldset class="grid gap-2">
        <legend class="mb-1 text-meta">Datasets</legend>
        <label class="check"
          ><input type="radio" name="scope" checked={all} onchange={() => (all = true)} />
          <span>All of them, also ones you make later</span></label
        >
        <label class="check"
          ><input type="radio" name="scope" checked={!all} onchange={() => (all = false)} />
          <span>Only some</span></label
        >
        {#if !all}
          <div class="grid gap-2 pl-6">
            {#each slugs as slug (slug)}
              <label class="check"
                ><input
                  type="checkbox"
                  checked={chosen.has(slug)}
                  onchange={(e) =>
                    e.currentTarget.checked ? chosen.add(slug) : void chosen.delete(slug)}
                /> <span class="data break-all">{slug}</span></label
              >
            {/each}
            <Field label="Names of datasets that don't exist yet (optional)">
              <input
                class="input data"
                bind:value={others}
                autocapitalize="none"
                autocomplete="off"
                spellcheck="false"
              />
            </Field>
          </div>
        {/if}
      </fieldset>
      <fieldset class="grid gap-2">
        <legend class="mb-1 text-meta">What it may do</legend>
        {#each ACTIONS as a (a.id)}
          <label class="check"
            ><input
              type="checkbox"
              checked={actions.has(a.id)}
              onchange={(e) =>
                e.currentTarget.checked ? actions.add(a.id) : void actions.delete(a.id)}
            /> <span>{a.label}: <span class="text-muted">{a.hint}</span></span></label
          >
        {/each}
      </fieldset>
      <div class="max-w-56">
        <Field label="Expires">
          <select class="input" name="expires" bind:value={days}>
            <option value="30">in 30 days</option>
            <option value="90">in 90 days</option>
            <option value="365">in a year</option>
            <option value="">never</option>
          </select>
        </Field>
      </div>
      <Problem error={createError} />
      <div class="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy || !!problem}
          >{busy ? "Making it…" : "Make token"}</Button
        >
        {#if problem}<span class="text-meta text-muted">{problem}</span>{/if}
      </div>
    </form>
  </Section>
</div>

<ConfirmDialog
  bind:open={() => revoking !== null, (open) => !open && (revoking = null)}
  title="Revoke {revoking?.name ?? ''}?"
  action="Revoke"
  onconfirm={() => revoke(revoking!)}
>
  <p>Anything that uses this token stops working at once. This can't be undone.</p>
</ConfirmDialog>
