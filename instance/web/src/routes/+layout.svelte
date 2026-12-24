<script lang="ts">
  import "../app.css";
  import { goto, invalidate } from "$app/navigation";
  import { page } from "$app/state";
  import {
    AccountMenu,
    Brand,
    ServerSignature,
    Shell,
    SideNav,
    hostOf,
    type NavGroup,
  } from "@igloo/ui";
  import { logout } from "$lib/api";
  import { instance } from "$lib/instance.svelte";
  import { nameOf } from "$lib/text";
  import { stopUploads, uploading } from "$lib/uploads.svelte";

  let { data, children } = $props();

  let url = $derived(new URL(data.status.url));
  let name = $derived(data.status.name ?? url.host);
  let me = $derived(data.status.account);
  let port = $derived(url.port || (url.protocol === "https:" ? "443" : "80"));

  /** The console is on the dark ground all the way down; what visitors see is on white. */
  let inConsole = $derived(/^\/admin(\/|$)/.test(page.url.pathname));
  $effect(() => {
    document.body.classList.toggle("ground", inConsole);
  });

  /** On a shared site, the server and its bucket are the admins' business. */
  let runsIt = $derived(data.status.mode === "single" || !!me?.admin);
  let settingsTab = $derived(
    page.url.pathname.startsWith("/admin/settings")
      ? (page.url.searchParams.get("tab") ?? "general")
      : null,
  );
  let groups = $derived<NavGroup[]>([
    {
      label: "Data",
      items: [
        {
          label: "Datasets",
          href: "/admin",
          current: /^\/admin(\/(new|d\/.*))?$/.test(page.url.pathname),
        },
        {
          label: "Access log",
          href: "/admin/log",
          current: page.url.pathname.startsWith("/admin/log"),
        },
      ],
    },
    ...(me?.uploads
      ? [
          {
            label: "Automation",
            items: [
              {
                label: "Publishing tokens",
                href: "/admin/settings?tab=tokens",
                current: settingsTab === "tokens",
              },
            ],
          },
        ]
      : []),
    {
      label: "Instance",
      items: [
        { label: "Settings", href: "/admin/settings", current: settingsTab === "general" },
        ...(runsIt
          ? [
              {
                label: "Storage and health",
                href: "/admin/settings?tab=storage",
                current: settingsTab === "storage",
              },
            ]
          : []),
        ...(data.status.mode === "multi" && me?.admin
          ? [
              {
                label: "Accounts",
                href: "/admin/accounts",
                current: page.url.pathname.startsWith("/admin/accounts"),
              },
            ]
          : []),
      ],
    },
  ]);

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

{#snippet side()}<SideNav {groups} />{/snippet}

<Shell side={inConsole && me ? side : undefined}>
  {#snippet brand()}
    <Brand name={inConsole ? "Igloo" : name} />
    {#if inConsole}
      <!-- Whose console this is: the colors are the same everywhere, the address is not. -->
      <span
        class="ml-3 flex min-w-0 items-center gap-1.5 rounded-full border border-line-soft px-2.5 py-1 font-mono text-label leading-none text-muted"
        title={data.status.name ?? undefined}
      >
        {#if data.status.claimed}<span
            aria-hidden="true"
            class="size-1.5 shrink-0 rounded-full bg-live"
          ></span>{/if}
        <span class="truncate">{url.host}{data.status.claimed ? "" : " · not set up"}</span>
      </span>
    {/if}
  {/snippet}
  {#snippet account()}
    {#if inConsole}
      <a href="/" class="hidden text-fg no-underline hover:underline sm:inline">Public site ↗</a>
    {/if}
    {#if data.status.mainSite}
      <a
        href={data.status.mainSite}
        class="hidden no-underline hover:underline sm:inline {inConsole ? 'text-fg' : 'text-muted'}"
        >{inConsole ? hostOf(data.status.mainSite) : "Part of the Igloo network"} ↗</a
      >
    {/if}
    {#if me}
      {#if !inConsole}<a href="/admin">Console</a>{/if}
      <AccountMenu
        label={nameOf(me)}
        items={[
          { label: "Your console", href: "/admin" },
          { label: "What visitors see", href: "/" },
          { label: "Sign out", onSelect: signOut },
        ]}
      />
    {:else if !inConsole}
      <a href="/admin">Sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}<ServerSignature
      host={url.hostname}
      version={data.status.software}
      {port}
    />{/snippet}
  {@render children()}
</Shell>
