<script lang="ts">
  /** The search box. Extra filters appear on the search page. */
  let { q = "" }: { q?: string } = $props();
</script>

<form method="get" action="/search" role="search" class="flex gap-2">
  <input
    class="input"
    type="search"
    name="q"
    value={q}
    maxlength="300"
    placeholder="Search datasets"
    aria-label="Search datasets"
  />
  <button type="submit" class="shrink-0 border border-line px-3">Search</button>
</form>
