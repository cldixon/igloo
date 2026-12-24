<script lang="ts">
  import { goto, invalidate } from "$app/navigation";
  import { page } from "$app/state";
  import { Button, Field, PasswordInput } from "@igloo/ui";
  import { login } from "$lib/api";
  import AuthPage from "$lib/components/AuthPage.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import { safeNext } from "$lib/text";

  let { data } = $props();
  let password = $state("");
  let busy = $state(false);
  let error = $state<unknown>(null);
  let next = $derived(safeNext(page.url.searchParams.get("next"), page.url.origin));

  $effect(() => {
    if (data.auth.setup) void goto("/setup", { replaceState: true });
    else if (data.auth.signedIn) void goto(next, { replaceState: true });
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!password) return;
    busy = true;
    error = null;
    try {
      await login(password);
      // The effect above goes on from here.
      await invalidate("igloo:session");
    } catch (e) {
      error = e;
      password = "";
    }
    busy = false;
  }
</script>

<AuthPage
  title="Sign in"
  intro={next.startsWith("/connect")
    ? "A command line asked to connect to this instance. Sign in first, then you can decide."
    : "This is for the owner of this instance."}
>
  <form class="grid gap-5" onsubmit={submit}>
    <Field
      label="Password"
      hint={data.auth.passwordFrom === "env"
        ? "It is the one set as IGLOO_PASSWORD where this instance runs."
        : undefined}
    >
      <!-- svelte-ignore a11y_autofocus -->
      <PasswordInput
        name="password"
        bind:value={password}
        autocomplete="current-password"
        autofocus
        required
      />
    </Field>
    <Problem {error} />
    <div>
      <Button type="submit" variant="primary" disabled={busy}
        >{busy ? "Signing in…" : "Sign in"}</Button
      >
    </div>
  </form>
</AuthPage>
