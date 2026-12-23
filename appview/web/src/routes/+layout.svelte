<script lang="ts">
  import "../app.css";
  import { page } from "$app/state";
  import { AccountMenu, Brand, NavLink, Shell, type MenuItem } from "@igloo/ui";

  let { data, children } = $props();

  async function signOut() {
    await fetch("/logout", { method: "POST" });
    location.href = "/";
  }

  let menu = $derived<MenuItem[]>([
    { label: "Account", href: "/account" },
    ...(data.viewer?.admin ? [{ label: "Admin", href: "/admin" }] : []),
    { label: "Sign out", onSelect: signOut },
  ]);
  const at = (path: string) => page.url.pathname.startsWith(path);
</script>

<svelte:head>
  <title>igloo</title>
  <meta
    name="description"
    content="Public datasets that people publish from their own storage. Find one, check it, load it."
  />
</svelte:head>

<Shell>
  {#snippet brand()}<Brand />{/snippet}
  {#snippet nav()}
    <NavLink href="/search" current={at("/search")}>search</NavLink>
    <NavLink href="/instances" current={at("/instances")}>instances</NavLink>
    <NavLink href="/deploy" current={at("/deploy")}>publish</NavLink>
  {/snippet}
  {#snippet account()}
    {#if data.viewer}
      <AccountMenu
        label={data.viewer.handle ? `@${data.viewer.handle}` : data.viewer.did}
        items={menu}
      />
    {:else}
      <a href="/login" class="text-meta">sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}
    An index of public dataset records. Files stay with their owners and never pass through this
    site. <a href="/policy">Content policy</a> ·
    <a href="https://github.com/cldixon/igloo">Source</a>
  {/snippet}
  {@render children()}
</Shell>
