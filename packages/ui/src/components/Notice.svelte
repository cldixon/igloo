<script lang="ts">
  import type { Snippet } from "svelte";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import Check from "@lucide/svelte/icons/circle-check";
  import Info from "@lucide/svelte/icons/info";

  /**
   * A message about what just happened or why something can't happen.
   * Errors are announced to screen readers.
   */
  let {
    tone = "info",
    title,
    children,
    actions,
  }: {
    tone?: "info" | "success" | "error";
    title?: string;
    children?: Snippet;
    actions?: Snippet;
  } = $props();

  let Icon = $derived(tone === "error" ? Alert : tone === "success" ? Check : Info);
</script>

<div
  role={tone === "error" ? "alert" : "status"}
  class="flex gap-3 rounded-panel border px-4 py-3 {tone === 'error'
    ? 'border-danger bg-danger/5'
    : tone === 'success'
      ? 'border-live bg-sunken'
      : 'border-transparent bg-sunken'}"
>
  <Icon
    size={18}
    aria-hidden="true"
    class="mt-0.5 shrink-0 {tone === 'error' ? 'text-danger' : 'text-link'}"
  />
  <div class="grid min-w-0 flex-1 gap-1">
    {#if title}<p class="font-medium">{title}</p>{/if}
    {#if children}<div class="text-meta [&>*+*]:mt-1">{@render children()}</div>{/if}
    {#if actions}<div class="flex flex-wrap gap-2 pt-1">{@render actions()}</div>{/if}
  </div>
</div>
