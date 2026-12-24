<script lang="ts">
  import Check from "@lucide/svelte/icons/check";
  import Minus from "@lucide/svelte/icons/minus";
  import X from "@lucide/svelte/icons/x";
  import type { ChecklistItem } from "../types.js";

  /** Things that were checked, each with how it went and, when it matters, what to do. */
  let { items }: { items: ChecklistItem[] } = $props();

  const MARKS = {
    pass: { Icon: Check, word: "passed" },
    fail: { Icon: X, word: "failed" },
    skip: { Icon: Minus, word: "skipped" },
  };
</script>

<ul class="grid border-t border-line-soft">
  {#each items.map( (item) => ({ ...item, Icon: MARKS[item.status].Icon }) ) as { Icon, ...item } (item.id)}
    <li
      class="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 border-b border-line-soft py-3"
      data-check={item.id}
      data-status={item.status}
    >
      <span
        aria-hidden="true"
        class="pt-1 {item.status === 'fail'
          ? 'text-danger'
          : item.status === 'pass'
            ? 'text-link'
            : 'text-muted'}"><Icon size={16} strokeWidth={2.5} /></span
      >
      <div class="grid gap-0.5">
        <p class={item.status === "fail" ? "font-semibold" : ""}>
          {item.label}
          <span class={item.status === "pass" ? "sr-only" : "font-normal text-muted"}
            >({MARKS[item.status].word})</span
          >
        </p>
        {#if item.detail}<p class="max-w-reading text-meta break-words text-muted">
            {item.detail}
          </p>{/if}
      </div>
    </li>
  {/each}
</ul>
