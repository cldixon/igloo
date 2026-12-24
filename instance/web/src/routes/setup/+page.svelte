<script lang="ts">
  import { goto, invalidate } from "$app/navigation";
  import { Button, Field, Notice, PasswordInput } from "@igloo/ui";
  import { setUp } from "$lib/api";
  import AuthPage from "$lib/components/AuthPage.svelte";
  import Problem from "$lib/components/Problem.svelte";

  let { data } = $props();
  let code = $state("");
  let password = $state("");
  let busy = $state(false);
  let tried = $state(false);
  let error = $state<unknown>(null);
  let short = $derived(password.length < 10);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    tried = true;
    if (short || !code.trim()) return;
    busy = true;
    error = null;
    try {
      await setUp(code.trim(), password);
      await invalidate("igloo:session");
      await goto("/admin", { replaceState: true });
    } catch (e) {
      error = e;
    }
    busy = false;
  }
</script>

{#if !data.auth.setup && !busy}
  <AuthPage title="This instance is already set up">
    <div><Button href="/login" variant="primary">Sign in</Button></div>
  </AuthPage>
{:else}
  <AuthPage
    title="Set up your Igloo"
    intro="Choose the password you will sign in with. The setup code shows that this instance is yours."
  >
    <form class="grid gap-5" onsubmit={submit} novalidate>
      <Field
        label="Setup code"
        hint="It is in the log this instance printed when it started, unless you chose one yourself with IGLOO_SETUP_CODE."
        error={tried && !code.trim() ? "Enter the setup code." : null}
      >
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="input data"
          name="code"
          bind:value={code}
          autofocus
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
        />
      </Field>
      <Field
        label="Password"
        hint="At least 10 characters."
        error={tried && short ? "Use at least 10 characters." : null}
      >
        <PasswordInput name="password" bind:value={password} autocomplete="new-password" />
      </Field>
      <Problem {error} />
      {#if data.instance.version && location.protocol === "http:" && !["localhost", "127.0.0.1"].includes(location.hostname)}
        <Notice
          >This page isn't on https, so others on the same network could read the password.</Notice
        >
      {/if}
      <div>
        <Button type="submit" variant="primary" disabled={busy}
          >{busy ? "Setting up…" : "Continue"}</Button
        >
      </div>
    </form>
  </AuthPage>
{/if}
