<script lang="ts">
  import { page } from "$app/state";
  import type { CreatedToken, Dataset, Scope, Token } from "@igloo/api";
  import {
    Button,
    CodeBlock,
    CopyButton,
    Field,
    Loading,
    Notice,
    PageHeader,
    Section,
    formatDate,
    timeAgo,
  } from "@igloo/ui";
  import { SvelteSet } from "svelte/reactivity";
  import { createToken, listDatasets, listTokens, revokeToken } from "$lib/api";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import ScopeField from "$lib/components/ScopeField.svelte";
  import { scopeLabel } from "$lib/scopes";
  import { hostName } from "$lib/snippets";

  let tokens = $state<Token[] | null>(null);
  let datasets = $state<Dataset[]>([]);
  let error = $state<unknown>(null);
  Promise.all([listTokens(), listDatasets()]).then(
    ([t, d]) => {
      tokens = t.tokens;
      datasets = d.datasets;
    },
    (e) => (error = e),
  );

  let name = $state("");
  let scope = $state<Scope>("read");
  let some = $state(false);
  const chosen = new SvelteSet<string>();
  let days = $state("90");
  let busy = $state(false);
  let createError = $state<unknown>(null);
  let made = $state<CreatedToken | null>(null);
  let revoking = $state<Token | null>(null);

  /** Only a token that reads or writes can be kept to some datasets. */
  let limited = $derived(some && scope !== "admin");

  async function create(event: SubmitEvent) {
    event.preventDefault();
    createError = null;
    if (!name.trim()) return void (createError = new Error("Give the token a name."));
    if (limited && chosen.size === 0) {
      return void (createError = new Error("Choose at least one dataset."));
    }
    busy = true;
    try {
      made = await createToken({
        name: name.trim(),
        scope,
        datasets: limited ? [...chosen] : ["*"],
        ...(days && {
          expiresAt: new Date(Date.now() + Number(days) * 86_400_000).toISOString(),
        }),
      });
      tokens = [made.token, ...(tokens ?? [])];
      name = "";
    } catch (e) {
      createError = e;
    }
    busy = false;
  }
  const expired = (t: Token) => !!t.expiresAt && Date.parse(t.expiresAt) < Date.now();
</script>

<svelte:head><title>Access tokens</title></svelte:head>

<PageHeader
  title="Access tokens"
  description="A token lets a script, a server or an AI tool use this instance as you. On your own computer you don't need one: sign in with the igloo command line."
/>

<div class="grid max-w-reading gap-10">
  {#if made}
    <div class="grid gap-5">
      <Notice tone="success" title="Copy the token now. It is shown only this once">
        <p class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <code class="data break-all" data-testid="secret">{made.secret}</code>
          <CopyButton value={made.secret} label="copy token" />
        </p>
        <p>Keep it like a password.</p>
      </Notice>
      <CodeBlock
        label="Use it in a script"
        code={`export IGLOO_INSTANCE=${hostName(page.url.origin)}\nexport IGLOO_TOKEN=igloo_…\nigloo ls`}
      />
    </div>
  {/if}

  <Section title="Your tokens">
    <Problem {error} />
    {#if tokens === null}
      {#if !error}<Loading />{/if}
    {:else if tokens.length === 0}
      <p class="text-muted">You haven't made any yet.</p>
    {:else}
      <ul class="border-t border-line-soft">
        {#each tokens as t (t.id)}
          <li
            class="flex items-center justify-between gap-4 border-b border-line-soft py-3"
            data-token={t.name}
          >
            <div class="grid min-w-0 gap-0.5">
              <p>
                <span class="font-medium break-words">{t.name}</span>
                <span class="data text-muted">{t.hint}…</span>
              </p>
              <p class="text-meta break-words text-muted">
                {scopeLabel(t.scope)} · {t.datasets[0] === "*"
                  ? "every dataset"
                  : t.datasets.join(", ")}
              </p>
              <p class="text-meta text-muted">
                {#if t.expiresAt}<span class={expired(t) ? "text-danger" : ""}
                    >{expired(t) ? "Expired" : "Expires"} {formatDate(t.expiresAt)}</span
                  >{:else}Doesn't expire{/if} · {t.lastUsedAt
                  ? `last used ${timeAgo(t.lastUsedAt)}`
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
    <form class="tile grid gap-6" onsubmit={create} novalidate>
      <div class="grid items-start gap-5 sm:grid-cols-[minmax(0,1fr)_11rem]">
        <Field label="Name" hint="To recognise it later.">
          <input
            class="input"
            name="token-name"
            bind:value={name}
            maxlength="100"
            placeholder="Nightly export"
            autocomplete="off"
          />
        </Field>
        <Field label="It works for">
          <select class="input" name="expires" bind:value={days}>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
            <option value="">No end date</option>
          </select>
        </Field>
      </div>
      <ScopeField bind:value={scope} label="What it may do" />
      {#if scope !== "admin" && datasets.length > 0}
        <fieldset class="grid gap-3">
          <legend class="mb-2 text-meta font-medium">Which datasets</legend>
          <label class="check"
            ><input type="radio" bind:group={some} value={false} /> All of them, also later ones</label
          >
          <label class="check"
            ><input type="radio" bind:group={some} value={true} /> Only these</label
          >
          {#if some}
            <div class="grid max-h-60 gap-2 overflow-y-auto pl-6">
              {#each datasets as d (d.slug)}
                <label class="check"
                  ><input
                    type="checkbox"
                    checked={chosen.has(d.slug)}
                    onchange={(e) =>
                      e.currentTarget.checked ? chosen.add(d.slug) : void chosen.delete(d.slug)}
                  /> <span class="data break-all">{d.slug}</span></label
                >
              {/each}
            </div>
          {/if}
        </fieldset>
      {/if}
      <Problem error={createError} />
      <div>
        <Button type="submit" variant="primary" disabled={busy}
          >{busy ? "Making it…" : "Make a token"}</Button
        >
      </div>
    </form>
  </Section>
</div>

<ConfirmDialog
  bind:open={() => revoking !== null, (open) => !open && (revoking = null)}
  title="Revoke {revoking?.name ?? ''}?"
  action="Revoke it"
  onconfirm={async () => {
    const { id } = revoking!;
    await revokeToken(id);
    tokens = tokens!.filter((t) => t.id !== id);
    if (made?.token.id === id) made = null;
  }}
>
  <p>Anything that uses this token stops working at once. You can always make a new one.</p>
</ConfirmDialog>
