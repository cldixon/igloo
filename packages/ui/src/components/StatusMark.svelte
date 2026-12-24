<script lang="ts">
  import type { Status } from "../types.js";

  /**
   * Published (a dot in the theme's color) or not (a hollow one), and the word
   * for it. `compact` keeps the word for screen readers only.
   */
  let {
    status,
    label,
    compact = false,
  }: { status: Status; label: string; compact?: boolean } = $props();
</script>

<span
  class="inline-flex items-center gap-1.5 data whitespace-nowrap {status === 'live'
    ? 'text-fg'
    : 'text-muted'}"
  data-status={status}
  title={compact ? label : undefined}
>
  <span
    aria-hidden="true"
    class="inline-block size-2 shrink-0 rounded-full border {status === 'live'
      ? 'border-live bg-live'
      : status === 'dark'
        ? 'border-dark bg-transparent'
        : 'border-dashed border-dark'}"
  ></span>
  <span class={compact ? "sr-only" : ""}>{label}</span>
</span>
