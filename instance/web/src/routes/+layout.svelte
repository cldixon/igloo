<script lang="ts">
  import "../app.css";
  import { goto, invalidate } from "$app/navigation";
  import { AccountMenu, ServerSignature, Shell } from "@igloo/ui";
  import { logout } from "$lib/api";

  let { data, children } = $props();

  let host = $derived(new URL(data.status.url).host);
  let name = $derived(data.status.name ?? host);

  async function signOut() {
    await logout();
    await invalidate("igloo:session");
    await goto("/");
  }
</script>

<svelte:head><title>{name}</title></svelte:head>

<Shell>
  {#snippet brand()}<a href="/" class="no-underline">{name}</a>{/snippet}
  {#snippet account()}
    {#if data.status.account}
      <AccountMenu
        label={data.status.account.handle ?? data.status.account.did}
        items={[
          { label: "Console", href: "/admin" },
          { label: "Sign out", onSelect: signOut },
        ]}
      />
    {:else}
      <a href="/admin" class="text-meta text-muted">sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}<ServerSignature {host} version={data.status.software} />{/snippet}
  {@render children()}
</Shell>
