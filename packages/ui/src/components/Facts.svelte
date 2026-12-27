<script lang="ts">
  /** Short facts about a thing, for the side of its page: licence, size, format. */
  let { facts }: { facts: { label: string; value: string }[] } = $props();
</script>

<dl class="tile py-3!">
  {#each facts as fact (fact.label)}
    <div
      class="flex flex-wrap items-baseline justify-between gap-x-4 border-b border-line-soft py-3 last:border-b-0"
    >
      <dt class="text-meta text-muted">{fact.label}</dt>
      <dd class="ml-auto min-w-0 data text-right wrap-anywhere">{fact.value}</dd>
    </div>
  {/each}
</dl>
