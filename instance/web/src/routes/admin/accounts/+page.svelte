<script lang="ts">
  import {
    Badge,
    Button,
    EmptyState,
    Loading,
    Notice,
    PageHeader,
    formatBytes,
    formatDate,
    plural,
  } from "@igloo/ui";
  import type { Account } from "@igloo/shared";
  import { onMount } from "svelte";
  import { deleteAccountFiles, hideAccount, listAccounts } from "$lib/api";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import { nameOf } from "$lib/text";

  let { data } = $props();
  let allowed = $derived(data.status.mode === "multi" && !!data.status.account?.admin);

  let accounts = $state<Account[] | null>(null);
  let error = $state<unknown>(null);
  let done = $state<string | null>(null);
  let hiding = $state<Account | null>(null);
  let deleting = $state<Account | null>(null);

  onMount(async () => {
    if (!allowed) return;
    try {
      accounts = (await listAccounts()).accounts;
    } catch (e) {
      error = e;
    }
  });

  const replace = (account: Account) =>
    (accounts = accounts!.map((a) => (a.did === account.did ? account : a)));

  async function setHidden(account: Account, hidden: boolean) {
    replace((await hideAccount(account.did, hidden)).account);
    done = `${nameOf(account)} is ${hidden ? "hidden" : "visible again"}.`;
  }
  async function show(account: Account) {
    error = null;
    try {
      await setHidden(account, false);
    } catch (e) {
      error = e;
    }
  }
  async function deleteFiles(account: Account) {
    const { deleted, account: now } = await deleteAccountFiles(account.did);
    replace(now);
    done = `Deleted ${plural(deleted, "object")} of ${nameOf(account)}, and hid the account.`;
  }
</script>

<svelte:head><title>Accounts</title></svelte:head>

<div class="grid gap-6">
  <PageHeader title="Accounts" description="Everyone who has signed in here, newest first." />
  {#if !allowed}
    <EmptyState title="Only for admins">
      Accounts are managed by the admins of a site that takes many of them.
    </EmptyState>
  {:else}
    <Problem {error} />
    {#if done}<Notice tone="success">{done}</Notice>{/if}
    {#if accounts === null}
      {#if !error}<Loading />{/if}
    {:else}
      <ul class="border-t border-line-soft">
        {#each accounts as a (a.did)}
          <li
            class="grid gap-2 border-b border-line-soft py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
            data-account={nameOf(a)}
          >
            <div class="grid gap-0.5">
              <p class="flex flex-wrap items-center gap-2">
                <span class="font-semibold break-all">{nameOf(a)}</span>
                {#if a.admin}<Badge>admin</Badge>{/if}
                {#if a.hidden}<Badge strong>hidden</Badge>{/if}
              </p>
              {#if a.handle}<p class="data break-all text-muted">{a.did}</p>{/if}
              <p class="data text-muted">
                {plural(a.datasets, "dataset")} · {formatBytes(a.usedBytes)} · since {formatDate(
                  a.createdAt,
                )}
              </p>
            </div>
            {#if !a.admin}
              <div class="flex flex-wrap gap-2">
                {#if a.hidden}
                  <Button size="sm" onclick={() => show(a)}>Show again</Button>
                {:else}
                  <Button size="sm" onclick={() => (hiding = a)}>Hide</Button>
                {/if}
                <Button size="sm" onclick={() => (deleting = a)}>Delete files</Button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<ConfirmDialog
  bind:open={() => hiding !== null, (open) => !open && (hiding = null)}
  title="Hide {hiding ? nameOf(hiding) : ''}?"
  action="Hide account"
  onconfirm={() => setHidden(hiding!, true)}
>
  <p>
    They can't sign in, their publishing tokens stop working, and nothing of theirs is served or
    listed here. Nothing is deleted, and you can undo this.
  </p>
</ConfirmDialog>
<ConfirmDialog
  bind:open={() => deleting !== null, (open) => !open && (deleting = null)}
  title="Delete the files of {deleting ? nameOf(deleting) : ''}?"
  action="Delete for good"
  typed={deleting ? nameOf(deleting) : undefined}
  onconfirm={() => deleteFiles(deleting!)}
>
  <p>
    Deletes everything this account stored here, with its datasets and tokens, and hides the
    account. This can't be undone.
  </p>
  <p>The records in their own AT Protocol account stay: only they can delete those.</p>
</ConfirmDialog>
