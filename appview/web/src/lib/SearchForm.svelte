<script lang="ts">
  import { Button } from "@igloo/ui";

  /** The search box. Extra filters appear on the search page. */
  let { q = "" }: { q?: string } = $props();
</script>

<form method="get" action="/search" role="search" class="flex max-w-xl gap-2.5">
  <input
    class="input rounded-full! px-5!"
    type="search"
    name="q"
    value={q}
    maxlength="300"
    placeholder="rivers, elections, birds…"
    aria-label="Search datasets"
  />
  <Button type="submit" variant="primary">Search</Button>
</form>
