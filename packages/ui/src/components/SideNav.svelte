<script lang="ts">
  import type { NavGroup } from "../types.js";

  /** The console's pages in named groups, down the side. On a phone, one row that scrolls. */
  let { groups, label = "Console" }: { groups: NavGroup[]; label?: string } = $props();

  /** On a phone the current page can be out of sight to the right. */
  function showCurrent(nav: HTMLElement) {
    void groups;
    const link = nav.querySelector<HTMLElement>("[aria-current]");
    if (!link) return;
    const { left, right } = link.getBoundingClientRect();
    const box = nav.getBoundingClientRect();
    if (right > box.right) nav.scrollLeft += right - box.right + 16;
    else if (left < box.left) nav.scrollLeft -= box.left - left + 16;
  }
</script>

<nav
  aria-label={label}
  {@attach showCurrent}
  class="flex gap-1 overflow-x-auto px-4 py-3 md:grid md:gap-7 md:py-7"
>
  {#each groups as group (group.label)}
    <div class="flex gap-1 md:grid md:gap-0.5">
      <p class="eyebrow hidden px-3 pb-2 md:block">{group.label}</p>
      {#each group.items as item (item.href)}
        <a
          href={item.href}
          aria-current={item.current ? "page" : undefined}
          class="flex items-center justify-between gap-3 rounded-input px-3 py-1.5 text-meta whitespace-nowrap no-underline {item.current
            ? 'bg-sunken font-medium text-fg'
            : 'text-fg/80 hover:bg-sunken/60 hover:text-fg'}"
          >{item.label}{#if item.count != null}<span
              aria-hidden="true"
              class="hidden data text-muted md:inline">{item.count}</span
            >{/if}</a
        >
      {/each}
    </div>
  {/each}
</nav>
