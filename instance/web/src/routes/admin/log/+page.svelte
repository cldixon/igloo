<script lang="ts">
  import {
    Button,
    EmptyState,
    Loading,
    PageHeader,
    formatDateTime,
    plural,
    shortDid,
  } from "@igloo/ui";
  import type { GateLogEntry } from "@igloo/shared";
  import { onMount } from "svelte";
  import { gateLog } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";

  let entries = $state<GateLogEntry[] | null>(null);
  let cursor = $state<string | undefined>();
  let error = $state<unknown>(null);
  let busy = $state(false);

  async function load(from?: string) {
    busy = true;
    error = null;
    try {
      const page = await gateLog({ cursor: from });
      entries = from ? [...(entries ?? []), ...page.entries] : page.entries;
      cursor = page.cursor;
    } catch (e) {
      error = e;
    }
    busy = false;
  }
  onMount(() => load());

  const ACTIONS = {
    links: "asked for links",
    file: "asked for a file",
    manifest: "read the file list",
    dataset: "read the description",
  };
  const REASONS: Record<string, string> = {
    NoToken: "private, and they didn't say who they are",
    Private: "private",
    NoSuchDataset: "no such dataset",
    NoSuchVersion: "no such version",
    NoSuchFile: "no such file",
    NoSuchOwner: "no such account here",
    NoStorage: "the bucket isn't set up",
    BadManifest: "the version's file list is missing or damaged",
    ChangedFile: "the file changed in the bucket",
  };
</script>

<svelte:head><title>Access log</title></svelte:head>

<div class="grid gap-6">
  <PageHeader
    title="Access log"
    description="Who asked this instance for your data, and whether they got it. The last 10,000 requests are kept."
  >
    {#snippet actions()}<Button onclick={() => load()} disabled={busy}>Refresh</Button>{/snippet}
  </PageHeader>
  <Problem {error} />
  {#if entries === null}
    {#if !error}<Loading />{/if}
  {:else if entries.length === 0}
    <EmptyState title="Nobody has asked yet">
      Requests appear here once something is published.
    </EmptyState>
  {:else}
    <div class="table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th scope="col">when (UTC)</th>
            <th scope="col">dataset</th>
            <th scope="col">request</th>
            <th scope="col">who</th>
            <th scope="col">answer</th>
          </tr>
        </thead>
        <tbody>
          {#each entries as e, i (i)}
            <tr>
              <td class="data nowrap">{formatDateTime(e.at)}</td>
              <td class="data min-w-32 break-all"
                >{e.dataset ?? "-"}{e.version ? `@${e.version}` : ""}</td
              >
              <td class="nowrap"
                >{ACTIONS[e.action] ?? e.action}{e.files ? ` (${plural(e.files, "file")})` : ""}</td
              >
              <td class="nowrap" title={e.reader}
                >{#if e.reader}<span class="data">{shortDid(e.reader)}</span>{:else}<span
                    class="text-muted">not known</span
                  >{/if}</td
              >
              <td class={e.allowed ? "" : "font-semibold"}
                >{e.allowed ? "given" : "refused"}{#if e.reason}<span class="font-normal text-muted"
                    >: {REASONS[e.reason] ?? e.reason}</span
                  >{/if}</td
              >
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <p class="text-meta text-muted">
      Who asked is only known for private datasets, where people show who they are. Your own reading
      in the browser counts too.
    </p>
    {#if cursor}<div>
        <Button onclick={() => load(cursor)} disabled={busy}>{busy ? "Loading…" : "Older"}</Button>
      </div>{/if}
  {/if}
</div>
