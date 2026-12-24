<script lang="ts">
  /** Short facts about a thing, for the side of its page: licence, size, where it is. */
  type Fact = { label: string; value: string; href?: string | null; title?: string };
  let { facts }: { facts: Fact[] } = $props();
</script>

<dl class="tile py-3!">
  {#each facts as fact (fact.label)}
    <div
      class="flex flex-wrap items-baseline justify-between gap-x-4 border-b border-line-soft py-3 last:border-b-0"
    >
      <dt class="text-meta text-muted">{fact.label}</dt>
      <dd class="ml-auto min-w-0 data break-words text-right" title={fact.title}>
        {#if fact.href}<a href={fact.href} rel="nofollow noopener">{fact.value}</a
          >{:else}{fact.value}{/if}
      </dd>
    </div>
  {/each}
</dl>
