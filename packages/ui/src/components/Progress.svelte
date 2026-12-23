<script lang="ts">
  /** How much of something is done, from 0 to 1. `label` says what, for screen readers. */
  let { value, label }: { value: number; label: string } = $props();
  let percent = $derived(Math.round(Math.min(1, Math.max(0, value)) * 100));
</script>

<div
  role="progressbar"
  aria-label={label}
  aria-valuemin="0"
  aria-valuemax="100"
  aria-valuenow={percent}
  class="h-1.5 w-full border border-line"
>
  <div class="h-full bg-primary" style:width="{percent}%"></div>
</div>
