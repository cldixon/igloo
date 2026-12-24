<script lang="ts">
  /** One number worth seeing first, what it counts, and a few words about it. */
  let { label, value, note }: { label: string; value: string; note?: string } = $props();
</script>

<div class="grid content-start gap-2 rounded-panel border border-line-soft p-5">
  <span class="eyebrow">{label}</span>
  <span class="flex flex-wrap items-baseline gap-x-2.5"
    ><span class="font-mono text-[1.75rem] leading-none">{value}</span>{#if note}<span
        class="data text-muted">{note}</span
      >{/if}</span
  >
</div>
