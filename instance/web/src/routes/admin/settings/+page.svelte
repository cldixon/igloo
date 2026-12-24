<script lang="ts">
  import { page } from "$app/state";
  import { goto, invalidate } from "$app/navigation";
  import {
    Button,
    Field,
    Loading,
    MetaList,
    Notice,
    PageHeader,
    Section,
    formatBytes,
    formatDateTime,
    hostOf,
    plural,
  } from "@igloo/ui";
  import { onMount } from "svelte";
  import type { RebuildResult } from "@igloo/shared";
  import { logout, rebuild, saveProfile } from "$lib/api";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import SelfTest from "$lib/components/SelfTest.svelte";
  import TokensPanel from "$lib/components/TokensPanel.svelte";
  import { instance } from "$lib/instance.svelte";
  import { duration } from "$lib/text";
  import { stopUploads } from "$lib/uploads.svelte";

  let { data } = $props();
  let status = $derived(data.status);
  let account = $derived(status.account!);
  /** On a shared site, the server and its bucket are the admins' business. */
  let runsIt = $derived(status.mode === "single" || account.admin);

  // Claiming and publishing change these in the background.
  onMount(() => {
    void instance.load();
    void invalidate("igloo:session");
  });

  let detail = $derived(instance.detail);
  let warnings = $derived(detail?.warnings.filter((w) => w.code !== "signed-out") ?? []);

  let name = $state("");
  let description = $state("");
  let filled = false;
  $effect(() => {
    if (filled || !detail) return;
    filled = true;
    name = detail.profile.name ?? "";
    description = detail.profile.description ?? "";
  });
  let saving = $state(false);
  let saved = $state(false);
  let saveError = $state<unknown>(null);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    saving = true;
    saved = false;
    saveError = null;
    try {
      await saveProfile({ name: name.trim(), description: description.trim() });
      saved = true;
      await Promise.all([invalidate("igloo:session"), instance.load()]);
    } catch (e) {
      saveError = e;
    }
    saving = false;
  }

  let rebuilding = $state(false);
  let rebuilt = $state<RebuildResult | null>(null);
  let rebuildError = $state<unknown>(null);
  let lastRebuild = $derived(rebuilt ?? detail?.rebuild ?? null);
  async function runRebuild() {
    rebuilding = true;
    rebuildError = null;
    try {
      rebuilt = await rebuild();
    } catch (e) {
      rebuildError = e;
    }
    rebuilding = false;
  }

  let leaving = $state(false);
  async function signOutEverywhere() {
    stopUploads();
    await logout(true);
    instance.clear();
    await goto("/admin");
    await invalidate("igloo:session");
  }

  /** The console's side links go to these. */
  const PAGES = {
    general: { title: "Settings", description: "What this instance is called, and upkeep." },
    tokens: {
      title: "Publishing tokens",
    },
    storage: {
      title: "Storage and health",
      description: "The bucket your files are in, and a test that everything works.",
    },
  };
  let current = $derived.by((): keyof typeof PAGES => {
    const asked = page.url.searchParams.get("tab");
    if (asked === "tokens" && account.uploads) return asked;
    if (asked === "storage" && runsIt) return asked;
    return "general";
  });
</script>

<svelte:head><title>{PAGES[current].title}</title></svelte:head>

<div class="grid gap-8">
  <PageHeader {...PAGES[current]} />
  <Problem
    error={instance.error ? new Error(instance.error) : null}
    title="Couldn't read all settings"
  />
  {#if runsIt}
    {#each warnings as warning (warning.code)}<Notice>{warning.message}</Notice>{/each}
  {/if}

  {#if current === "general"}
    <div class="grid gap-12">
      {#if runsIt}
        <Section
          title="This instance"
          description="Shown on the public page, and in a record in your account that leads people here from your handle."
        >
          {#if detail}
            <form class="grid max-w-reading gap-4" onsubmit={save}>
              <Field label="Name">
                <input
                  class="input"
                  name="name"
                  bind:value={name}
                  maxlength="100"
                  placeholder={hostOf(status.url)}
                />
              </Field>
              <Field label="Description">
                <textarea
                  class="input"
                  name="description"
                  bind:value={description}
                  maxlength="1000"
                  rows="3"></textarea>
              </Field>
              <Problem error={saveError} title="Not saved" />
              <div class="flex items-center gap-3">
                <Button type="submit" variant="primary" disabled={saving}
                  >{saving ? "Saving…" : "Save"}</Button
                >
                <span role="status" class="text-meta text-muted">{saved ? "Saved." : ""}</span>
              </div>
            </form>
          {:else if !instance.error}<Loading />{/if}
        </Section>
      {/if}

      <Section
        title="Rebuild"
        description="Fills this instance's database again from what is in your account and the bucket: after restoring or moving the instance, or when something published is missing here. Safe at any time. Versions in preparation and tokens can't be brought back this way."
      >
        <Problem error={rebuildError} />
        {#if rebuilding || (lastRebuild && !lastRebuild.finishedAt)}
          <Loading label="Rebuilding…" />
        {:else if lastRebuild}
          <Notice
            tone={lastRebuild.error ? "error" : "success"}
            title={lastRebuild.error ? "The last rebuild stopped early" : "Rebuilt"}
          >
            {#if lastRebuild.error}<p>{lastRebuild.error}</p>{/if}
            <p>
              {formatDateTime(lastRebuild.finishedAt)} UTC: {plural(
                lastRebuild.datasets.length,
                "dataset",
              )} found.
            </p>
            {#if lastRebuild.skipped.length > 0}
              <p>Left out:</p>
              <ul class="list-disc pl-5">
                {#each lastRebuild.skipped as s, i (i)}<li class="break-words">
                    {s.name}: {s.reason}
                  </li>{/each}
              </ul>
            {/if}
          </Notice>
        {/if}
        <div>
          <Button onclick={runRebuild} disabled={rebuilding}
            >{rebuilding ? "Rebuilding…" : "Rebuild now"}</Button
          >
        </div>
      </Section>

      <Section
        title="Sign out everywhere"
        description="Ends every session of yours here, and this instance's permission to write to your account. Tokens can't publish until you sign in again. To only leave this browser, use Sign out in the menu."
      >
        <div><Button onclick={() => (leaving = true)}>Sign out everywhere…</Button></div>
      </Section>

      <p class="data text-muted">
        igloo {status.software}{#if detail?.limits}{` · ${formatBytes(detail.limits.usedBytes)} of ${formatBytes(detail.limits.quotaBytes)} used`}{/if}
      </p>
    </div>
  {:else if current === "tokens"}
    <TokensPanel {status} />
  {:else}
    <div class="grid gap-8">
      <Section
        title="Bucket"
        description="Set where this server is deployed, not here. The key itself is never shown."
      >
        {#if detail}
          <MetaList
            rows={[
              { label: "Bucket", value: detail.storage.bucket, mono: true },
              {
                label: "Server",
                value:
                  detail.storage.provider === "r2"
                    ? "Cloudflare R2"
                    : detail.storage.endpoint
                      ? hostOf(detail.storage.endpoint)
                      : "Amazon S3",
                mono: true,
              },
              { label: "Region", value: detail.storage.region, mono: true },
              ...(detail.storage.prefix
                ? [{ label: "Folder", value: detail.storage.prefix, mono: true }]
                : []),
              { label: "Access", value: detail.storage.readOnly ? "read only" : "read and write" },
              {
                label: "Public address",
                value: detail.storage.publicUrl ?? "none: files are only given out through links",
                mono: !!detail.storage.publicUrl,
              },
              { label: "Links work for", value: duration(detail.linkSeconds) },
            ]}
          />
        {:else if !instance.error}<Loading />{/if}
      </Section>
      <Section
        title="Self-test"
        description="Writes, reads and deletes a small file, and checks that strangers are refused."
      >
        <SelfTest />
      </Section>
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={leaving}
  title="Sign out everywhere?"
  action="Sign out everywhere"
  onconfirm={signOutEverywhere}
>
  <p>
    Publishing stops, by you and by your tokens, until you sign in again. Published datasets go on
    working.
  </p>
</ConfirmDialog>
