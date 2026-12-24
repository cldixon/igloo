<script lang="ts">
  import { beforeNavigate } from "$app/navigation";
  import { uploading } from "$lib/uploads.svelte";

  let { children } = $props();

  // Leaving the site stops uploads. The browser asks in its own words.
  beforeNavigate(({ willUnload, cancel }) => {
    if (willUnload && uploading()) cancel();
  });
</script>

<div class="grid gap-8">{@render children()}</div>
