<script lang="ts">
  import { beforeNavigate, goto } from "$app/navigation";
  import { onMount } from "svelte";
  import { Notice } from "@igloo/ui";
  import type { UpdateCheck } from "@igloo/shared";
  import { afterSignIn } from "$lib/after-sign-in";
  import { checkUpdate, logout } from "$lib/api";
  import SignIn from "$lib/components/SignIn.svelte";
  import { instance } from "$lib/instance.svelte";
  import { uploading } from "$lib/uploads.svelte";

  let { data, children } = $props();
  let account = $derived(data.status.account);
  let did = $derived(account?.did);

  let update = $state<UpdateCheck | null>(null);
  let signedOut = $derived(instance.warning("signed-out"));

  onMount(() => {
    if (!data.status.account) return;
    const path = afterSignIn.take();
    if (path) void goto(path, { replaceState: true });
  });

  $effect(() => {
    if (!did) return instance.clear();
    void instance.load();
    // An outdated instance is its admin's business. No answer is no news.
    if (data.status.account?.admin)
      checkUpdate().then(
        (u) => (update = u),
        () => {},
      );
  });

  // Going to another site stops uploads. The browser asks in its own words.
  beforeNavigate(({ willUnload, cancel }) => {
    if (willUnload && uploading()) cancel();
  });

  async function signInAgain() {
    await logout();
    location.assign("/admin");
  }
</script>

{#if !account}
  <SignIn status={data.status} />
{:else}
  <div class="grid gap-6">
    {#if signedOut}
      <Notice tone="error" title="Sign in again to publish">
        This instance's permission to write to your account has ended. What you published is still
        there and still works.
        {#snippet actions()}
          <button type="button" class="text-meta underline underline-offset-2" onclick={signInAgain}
            >Sign in again</button
          >
        {/snippet}
      </Notice>
    {/if}
    {#if update?.updateAvailable && update.latest}
      <Notice title="Version {update.latest.version} of igloo is out">
        This instance runs {update.current}.
        <a href={update.latest.url} rel="noopener">What's new, and how to update</a>
      </Notice>
    {/if}
    {@render children()}
  </div>
{/if}
