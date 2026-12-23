<script lang="ts">
  import { page } from "$app/state";
  import { Loading, Notice, PageHeader, SignInForm } from "@igloo/ui";
  import { listDatasets, login } from "$lib/api";

  let { data } = $props();

  let handle = $state("");
  let setupCode = $state("");
  let busy = $state(false);
  let failure = $state<string | null>(null);

  /** Why the server sent someone back here from signing in. */
  const REASONS: Record<string, string> = {
    sign_in_failed: "Signing in didn't work. Try again.",
    not_owner: "This instance belongs to another account.",
    unclaimed: "Enter the setup code to claim this instance.",
    blocked: "This account can't use this instance.",
  };
  let error = $derived(failure ?? REASONS[page.url.searchParams.get("error") ?? ""] ?? null);

  async function signIn(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    failure = null;
    try {
      location.assign((await login(handle, setupCode || undefined)).url);
    } catch (e) {
      failure = (e as Error).message;
      busy = false;
    }
  }
</script>

{#if !data.status.account}
  <div class="grid gap-6">
    <PageHeader title={data.status.claimed ? "Sign in" : "Claim this instance"} />
    <SignInForm onsubmit={signIn} bind:handle {error} {busy}>
      {#snippet fields()}
        {#if !data.status.claimed}
          <label class="grid gap-1">
            <span class="text-meta">Setup code, from the server's log</span>
            <input class="input" bind:value={setupCode} autocomplete="off" required />
          </label>
        {/if}
      {/snippet}
    </SignInForm>
  </div>
{:else}
  <div class="grid gap-6">
    <PageHeader
      title="Your datasets"
      description="The console's pages are being rebuilt. Until then, publish with the igloo CLI."
    />
    {#await listDatasets()}
      <Loading />
    {:then { datasets }}
      <ul class="grid gap-1">
        {#each datasets as dataset (dataset.slug)}
          <li>
            <span class="data">{dataset.slug}</span>
            <span class="text-meta text-muted">
              {dataset.state}{dataset.private ? ", private" : ""}
            </span>
          </li>
        {:else}
          <li class="text-muted">None yet.</li>
        {/each}
      </ul>
    {:catch e}
      <Notice tone="error">{e.message}</Notice>
    {/await}
  </div>
{/if}
