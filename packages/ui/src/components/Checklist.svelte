<script lang="ts">
  import Check from "@lucide/svelte/icons/check";
  import Minus from "@lucide/svelte/icons/minus";
  import Dots from "@lucide/svelte/icons/ellipsis";
  import X from "@lucide/svelte/icons/x";
  import type { ChecklistItem } from "../types.js";

  /** Things that were checked, each with how it went and, when it matters, what to do. */
  let { items }: { items: ChecklistItem[] } = $props();

  const MARKS = {
    pass: { Icon: Check, word: "passed", color: "text-link" },
    fail: { Icon: X, word: "failed", color: "text-danger" },
    skip: { Icon: Minus, word: "not reached", color: "text-muted" },
    wait: { Icon: Dots, word: "checking", color: "text-muted animate-pulse" },
  };
</script>

<ul class="grid border-t border-line-soft">
  {#each items as item (item.id)}
    {const { Icon, word, color } = $derived(MARKS[item.status])}
    <li
      class="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 border-b border-line-soft py-2.5"
      data-check={item.id}
      data-status={item.status}
    >
      <span aria-hidden="true" class="pt-1 {color}"><Icon size={16} strokeWidth={2.5} /></span>
      <div class="grid gap-0.5">
        <p
          class={item.status === "fail"
            ? "font-semibold"
            : item.status === "pass"
              ? ""
              : "text-muted"}
        >
          {item.label}<span class="sr-only"> ({word})</span>
        </p>
        {#if item.message}<p class="max-w-reading break-words">{item.message}</p>{/if}
        {#if item.hint}<p class="max-w-reading text-meta break-words text-muted">
            {item.hint}
          </p>{/if}
      </div>
    </li>
  {/each}
</ul>
