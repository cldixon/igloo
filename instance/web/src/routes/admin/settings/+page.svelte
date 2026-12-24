<script lang="ts">
  import { goto, invalidate } from "$app/navigation";
  import { Button, Field, PageHeader, PasswordInput, Section } from "@igloo/ui";
  import { changePassword, logout, saveInstance } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import { stopUploads, uploading } from "$lib/uploads.svelte";

  let { data } = $props();

  // svelte-ignore state_referenced_locally
  let name = $state(data.instance.name);
  // svelte-ignore state_referenced_locally
  let description = $state(data.instance.description ?? "");
  let saving = $state(false);
  let saved = $state(false);
  let error = $state<unknown>(null);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    if (!name.trim()) return void (error = new Error("Give this instance a name."));
    saving = true;
    try {
      await saveInstance({ name: name.trim(), description: description.trim() || null });
      await invalidate("igloo:session");
      saved = true;
    } catch (e) {
      error = e;
    }
    saving = false;
  }

  let current = $state("");
  let next = $state("");
  let changing = $state(false);
  let changed = $state(false);
  let passwordError = $state<unknown>(null);

  async function change(event: SubmitEvent) {
    event.preventDefault();
    passwordError = null;
    changed = false;
    if (next.length < 10) {
      return void (passwordError = new Error("Use at least 10 characters for the new password."));
    }
    changing = true;
    try {
      await changePassword(current, next);
      current = next = "";
      changed = true;
    } catch (e) {
      passwordError = e;
    }
    changing = false;
  }

  let leaving = $state<unknown>(null);
  async function signOut() {
    if (uploading() && !confirm("Files are still uploading. Sign out and stop them?")) return;
    try {
      await logout();
      stopUploads();
      await goto("/");
      await invalidate("igloo:session");
    } catch (e) {
      leaving = e;
    }
  }
</script>

<svelte:head><title>Settings</title></svelte:head>

<PageHeader title="Settings" />

<div class="grid max-w-reading gap-10">
  <Section title="This instance">
    <form class="grid gap-5" onsubmit={save} oninput={() => (saved = false)} novalidate>
      <Field label="Name" hint="At the top of your public page.">
        <input class="input" name="name" bind:value={name} maxlength="100" />
      </Field>
      <Field label="Description" hint="A sentence about whose data this is, or what it is about.">
        <textarea class="input" name="description" rows="2" bind:value={description} maxlength="500"
        ></textarea>
      </Field>
      <Problem {error} />
      <div class="flex items-center gap-4">
        <Button type="submit" variant="primary" disabled={saving}
          >{saving ? "Saving…" : "Save"}</Button
        >
        <span role="status" class="text-meta text-muted">{saved ? "Saved." : ""}</span>
      </div>
    </form>
  </Section>

  <Section title="Password">
    {#if data.auth.passwordFrom === "env"}
      <p class="text-muted">
        Your password is set with IGLOO_PASSWORD where this instance runs. Change it there.
      </p>
    {:else}
      <form class="grid gap-5" onsubmit={change} novalidate>
        <input type="text" name="username" value="owner" autocomplete="username" hidden readonly />
        <Field label="Password now">
          <PasswordInput name="current" bind:value={current} autocomplete="current-password" />
        </Field>
        <Field
          label="New password"
          hint="At least 10 characters. Every other browser that is signed in has to sign in again."
        >
          <PasswordInput name="next" bind:value={next} autocomplete="new-password" />
        </Field>
        <Problem error={passwordError} />
        <div class="flex items-center gap-4">
          <Button type="submit" disabled={changing || !current || !next}
            >{changing ? "Changing…" : "Change the password"}</Button
          >
          <span role="status" class="text-meta text-muted">{changed ? "Changed." : ""}</span>
        </div>
      </form>
    {/if}
  </Section>

  <Section title="Sign out">
    <p class="text-muted">This only signs out this browser. Your access tokens keep working.</p>
    <Problem error={leaving} />
    <div><Button onclick={signOut}>Sign out</Button></div>
  </Section>
</div>
