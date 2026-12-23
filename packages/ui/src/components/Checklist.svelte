<script lang="ts">
  import type { ChecklistItem } from "../types.js";

  /** Things that were checked, each with how it went and, when it matters, what to do. */
  let { items }: { items: ChecklistItem[] } = $props();

  const MARKS = {
    pass: { sign: "✓", word: "passed" },
    fail: { sign: "✕", word: "failed" },
    skip: { sign: "–", word: "skipped" },
  };
</script>

<ul class="grid border-t border-line-soft">
  {#each items as item (item.id)}
    <li
      class="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 border-b border-line-soft py-2"
      data-check={item.id}
      data-status={item.status}
    >
      <span aria-hidden="true" class="data {item.status === 'fail' ? 'font-bold' : 'text-muted'}"
        >{MARKS[item.status].sign}</span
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
