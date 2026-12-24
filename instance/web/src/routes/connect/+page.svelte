<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { DevicePending, Scope } from "@igloo/api";
  import { Button, Field, Loading } from "@igloo/ui";
  import { answerDevice, getDevice } from "$lib/api";
  import AuthPage from "$lib/components/AuthPage.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import ScopeField from "$lib/components/ScopeField.svelte";
  import { SCOPES } from "$lib/scopes";

  let { data } = $props();
  let code = $derived(page.url.searchParams.get("code")?.trim() ?? "");
  let typed = $state("");

  let asking = $state<DevicePending | null>(null);
  let scope = $state<Scope>("read");
  let answered = $state<"allowed" | "denied" | null>(null);
  let busy = $state(false);
  let error = $state<unknown>(null);

  $effect(() => {
    if (!data.auth.signedIn) {
      const next = encodeURIComponent(page.url.pathname + page.url.search);
      void goto(data.auth.setup ? "/setup" : `/login?next=${next}`, { replaceState: true });
      return;
    }
    asking = null;
    error = null;
    if (!code) return;
    getDevice(code).then(
      (found) => {
        asking = found;
        scope = found.scope;
      },
      (e) => (error = e),
    );
  });

  async function answer(allow: boolean) {
    busy = true;
    error = null;
    try {
      await answerDevice(asking!.userCode, allow, allow ? scope : undefined);
      answered = allow ? "allowed" : "denied";
    } catch (e) {
      error = e;
    }
    busy = false;
  }
</script>

{#if answered}
  <AuthPage title={answered === "allowed" ? "Connected" : "Not connected"}>
    <p role="status">
      {answered === "allowed"
        ? "You can go back to your terminal."
        : "Nothing was given access. You can close this page."}
    </p>
    {#if answered === "allowed"}
      <p class="text-meta text-muted">
        You can end this access at any time under <a href="/admin/tokens">Access tokens</a>.
      </p>
    {/if}
  </AuthPage>
{:else if !data.auth.signedIn}
  <AuthPage title="Connect a command line"><Loading /></AuthPage>
{:else if !code || (error && !asking)}
  <AuthPage title="Connect a command line" intro="Enter the code your terminal shows.">
    <Problem {error} />
    <form
      class="grid gap-5"
      onsubmit={(e) => {
        e.preventDefault();
        if (typed.trim())
          void goto(`/connect?code=${encodeURIComponent(typed.trim().toUpperCase())}`);
      }}
    >
      <Field label="Code">
        <input
          class="input data uppercase"
          name="code"
          bind:value={typed}
          placeholder="WXYZ-2345"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
        />
      </Field>
      <div><Button type="submit" variant="primary">Continue</Button></div>
    </form>
  </AuthPage>
{:else if !asking}
  <AuthPage title="Connect a command line"><Loading /></AuthPage>
{:else}
  <AuthPage title="Allow this to connect?">
    <div class="grid gap-1">
      <p class="font-medium break-words">{asking.client}</p>
      <p class="text-meta text-muted">
        wants to use this instance. Check that your terminal shows the same code:
      </p>
      <p
        class="mt-2 justify-self-start rounded-input bg-sunken px-4 py-2 font-mono text-[1.75rem] leading-tight tracking-[0.08em]"
        data-testid="code"
      >
        {asking.userCode}
      </p>
    </div>
    <ScopeField
      bind:value={scope}
      label="What it may do"
      among={SCOPES.slice(0, SCOPES.findIndex((s) => s.id === asking!.scope) + 1).map((s) => s.id)}
    />
    <Problem {error} />
    <div class="flex flex-wrap gap-2">
      <Button variant="primary" disabled={busy} onclick={() => answer(true)}>Allow</Button>
      <Button disabled={busy} onclick={() => answer(false)}>Deny</Button>
    </div>
    <p class="text-meta text-muted">
      If you didn't just run a command that asked for this, choose Deny.
    </p>
  </AuthPage>
{/if}
