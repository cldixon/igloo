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
  <title>Igloo</title>
  <meta
    name="description"
    content="Public datasets that people publish from their own storage. Find one, check it, load it."
  />
</svelte:head>

<Shell>
  {#snippet brand()}<Brand />{/snippet}
  {#snippet nav()}
    <NavLink href="/search" current={at("/search")}>Datasets</NavLink>
    <NavLink href="/instances" current={at("/instances")}>Instances</NavLink>
    <NavLink href="/deploy" current={at("/deploy")}>Publish</NavLink>
  {/snippet}
  {#snippet account()}
    {#if data.viewer}
      <AccountMenu
        label={data.viewer.handle ? `@${data.viewer.handle}` : data.viewer.did}
        items={menu}
      />
    {:else}
      <a href="/login">Sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}
    <div class="flex flex-wrap items-baseline justify-between gap-x-8 gap-y-3">
      <p>
        <span class="font-semibold text-fg">Igloo</span> lists public datasets. The files stay with their
        owners and never pass through this site.
      </p>
      <p class="flex gap-6">
        <a href="/policy" class="text-muted">Content policy</a>
        <a href="https://github.com/cldixon/igloo" class="text-muted">Source</a>
      </p>
    </div>
  {/snippet}
  {@render children()}
</Shell>
