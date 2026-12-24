<script lang="ts">
  import { DropdownMenu } from "bits-ui";
  import Avatar from "./Avatar.svelte";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import type { MenuItem } from "../types.js";

  /**
   * The signed-in account, top right: the handle in a pill, and a menu with
   * everything account-shaped (admin, public view, sign out). Signed out, a
   * plain "sign in" link takes its place (see SignInLink).
   */
  let { label, items }: { label: string; items: MenuItem[] } = $props();
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger
    class="flex min-w-0 max-w-48 items-center gap-2 rounded-control border border-line-soft py-1 pr-3 pl-1 data text-fg hover:border-edge sm:max-w-64"
  >
    <Avatar name={label} size={24} />
    <span class="truncate">{label}</span>
    <ChevronDown size={14} aria-hidden="true" class="shrink-0" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Portal>
    <DropdownMenu.Content
      align="end"
      sideOffset={6}
      class="z-50 min-w-48 rounded-panel border border-line-soft bg-surface p-1.5 text-meta text-fg shadow-lg"
    >
      {#each items as item (item.label)}
        {#if item.href}
          <DropdownMenu.Item
            class="block rounded-input px-3 py-1.5 text-fg no-underline outline-none data-highlighted:bg-sunken"
          >
            {#snippet child({ props })}
              <a {...props} href={item.href}>{item.label}</a>
            {/snippet}
          </DropdownMenu.Item>
        {:else}
          <DropdownMenu.Item
            onSelect={item.onSelect}
            class="block cursor-pointer rounded-input px-3 py-1.5 outline-none data-highlighted:bg-sunken"
            >{item.label}</DropdownMenu.Item
          >
        {/if}
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>
