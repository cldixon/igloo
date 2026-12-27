<script lang="ts">
  import "../app.css";
  import { page } from "$app/state";
  import { Brand, ServerSignature, Shell, SideNav, type NavGroup } from "@igloo/ui";

  let { data, children } = $props();

  let path = $derived(page.url.pathname);
  let inConsole = $derived(/^\/admin(\/|$)/.test(path));
  /** The owner's pages are on the dark ground all the way down; what visitors read is on white. */
  let dark = $derived(
    inConsole || /^\/(setup|login|connect)\/?$/.test(path) || (data.auth.setup && path === "/"),
  );
  $effect(() => {
    document.body.classList.toggle("ground", dark);
  });

  const under = (href: string) => path === href || path.startsWith(`${href}/`);
  let groups = $derived<NavGroup[]>([
    {
      label: "Data",
      items: [
        {
          label: "Datasets",
          href: "/admin",
          current: /^\/admin\/?$/.test(path) || under("/admin/d"),
        },
        { label: "Buckets", href: "/admin/buckets", current: under("/admin/buckets") },
      ],
    },
    {
      label: "Your igloo",
      items: [
        { label: "Access tokens", href: "/admin/tokens", current: under("/admin/tokens") },
        { label: "Settings", href: "/admin/settings", current: under("/admin/settings") },
      ],
    },
  ]);
</script>

<svelte:head><title>{data.instance.name}</title></svelte:head>

{#snippet side()}<SideNav {groups} />{/snippet}

<Shell side={inConsole && data.auth.signedIn ? side : undefined}>
  {#snippet brand()}
    <Brand name={dark ? "Igloo" : data.instance.name} />
    {#if dark}
      <span
        class="ml-3 flex min-w-0 items-center gap-1.5 rounded-full border border-line-soft px-2.5 py-1 font-mono text-label leading-none text-muted"
      >
        <span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-live"></span>
        <span class="truncate">{page.url.host}</span>
      </span>
    {/if}
  {/snippet}
  {#snippet account()}
    {#if inConsole}
      <a href="/" class="whitespace-nowrap text-fg no-underline hover:underline">Public page ↗</a>
    {:else if data.auth.signedIn}
      <a href="/admin">Console</a>
    {:else if !dark}
      <a href="/login" class="whitespace-nowrap">Sign in</a>
    {/if}
  {/snippet}
  {#snippet footer()}<ServerSignature url={page.url} version={data.instance.version} />{/snippet}
  {@render children()}
</Shell>
