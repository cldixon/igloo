<script lang="ts">
  import "../app.css";
  import { goto, invalidate } from "$app/navigation";
  import { page } from "$app/state";
  import { AccountMenu, NavLink, ServerSignature, Shell } from "@igloo/ui";
  import { logout } from "$lib/api";
  import { instance } from "$lib/instance.svelte";
  import { nameOf } from "$lib/text";
  import { stopUploads, uploading } from "$lib/uploads.svelte";

  let { data, children } = $props();

  let url = $derived(new URL(data.status.url));
  let name = $derived(data.status.name ?? url.host);
  let me = $derived(data.status.account);
  let port = $derived(url.port || (url.protocol === "https:" ? "443" : "80"));

  /** The console's pages. On a phone they are only in the account menu. */
  let pages = $derived(
    me
      ? [
          { label: "Datasets", href: "/admin" },
          { label: "Access log", href: "/admin/log" },
          { label: "Settings", href: "/admin/settings" },
          ...(data.status.mode === "multi" && me.admin
            ? [{ label: "Accounts", href: "/admin/accounts" }]
            : []),
        ]
      : [],
  );
  const isCurrent = (href: string) =>
    href === "/admin"
      ? /^\/admin(\/(new|d\/.*))?$/.test(page.url.pathname)
      : page.url.pathname.startsWith(href);

  async function signOut() {
    if (uploading() && !confirm("Files are still uploading. Sign out and stop them?")) return;
    stopUploads();
    await logout();
    instance.clear();
    await goto("/");
    await invalidate("igloo:session");
  }
</script>

<svelte:head><title>{name}</title></svelte:head>

<Shell>
  {#snippet brand()}<a href="/" class="no-underline">{name}</a>{/snippet}
  {#snippet nav()}
    {#if page.url.pathname.startsWith("/admin")}
      <span class="hidden items-center gap-4 md:flex">
        {#each pages as item (item.href)}
          <NavLink href={item.href} current={isCurrent(item.href)}>{item.label}</NavLink>
        {/each}
      </span>
    {/if}
  {/snippet}
  {#snippet account()}
    {#if me}
      <AccountMenu
        label={nameOf(me)}
        items={[
          ...pages,
          { label: "Public page", href: "/" },
          { label: "Sign out", onSelect: signOut },
        ]}
      />
    {:else}
      <a href="/admin" class="text-meta text-muted">sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}<ServerSignature
      host={url.hostname}
      version={data.status.software}
      {port}
    />{/snippet}
  {@render children()}
</Shell>
