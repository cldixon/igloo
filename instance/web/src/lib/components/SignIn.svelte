<script lang="ts">
  import { page } from "$app/state";
  import { Field, PageHeader, SignInForm } from "@igloo/ui";
  import type { Status } from "@igloo/shared";
  import { explain, login } from "$lib/api";
  import { SIGN_IN_ERRORS } from "$lib/errors";
  import { afterSignIn } from "$lib/after-sign-in";

  let { status }: { status: Status } = $props();

  let handle = $state("");
  let setupCode = $state("");
  let busy = $state(false);
  let failure = $state<string | null>(null);

  let claiming = $derived(!status.claimed);
  let sentBack = $derived(page.url.searchParams.get("error"));
  let error = $derived(
    failure ?? (sentBack ? (SIGN_IN_ERRORS[sentBack] ?? SIGN_IN_ERRORS.sign_in_failed!) : null),
  );

  async function signIn(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    failure = null;
    try {
      const { url } = await login(handle.trim(), claiming ? setupCode.trim() : undefined);
      afterSignIn.remember(claiming ? "/admin/setup" : page.url.pathname + page.url.search);
      location.assign(url);
    } catch (e) {
      failure = explain(e);
      busy = false;
    }
  }
</script>

<svelte:window onpageshow={(e) => e.persisted && (busy = false)} />

<div class="grid gap-6">
  <PageHeader
    title={claiming ? "Set up this instance" : "Sign in"}
    description={claiming
      ? "Nobody owns this instance yet. Sign in with the account that will publish from it, and enter the setup code that shows the server is yours."
      : status.mode === "multi"
        ? "Any AT Protocol account can sign in, such as the one you use on Bluesky."
        : "The console is for the owner of this instance."}
  />
  <SignInForm onsubmit={signIn} bind:handle {error} {busy}>
    {#snippet fields()}
      {#if claiming}
        <Field
          label="Setup code"
          hint="The server prints it in its log when it starts. If you set IGLOO_SETUP_CODE, it is that."
        >
          <input
            class="input data"
            name="setup-code"
            bind:value={setupCode}
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            required
          />
        </Field>
      {/if}
    {/snippet}
    {#snippet note()}
      You will approve this on your own account's page. This site never sees your password. It asks
      only to write igloo's records.
    {/snippet}
  </SignInForm>
</div>
