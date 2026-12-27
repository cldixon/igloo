<script lang="ts">
  import { Notice } from "@igloo/ui";
  import { explain } from "$lib/errors";

  /** Something failed: what happened, and what to do about it. Nothing without an error. */
  let { error, title }: { error: unknown; title?: string } = $props();
  let said = $derived(error ? explain(error) : null);
</script>

{#if said}
  <Notice tone="error" {title}>
    <p>{said.message}</p>
    {#if said.hint}<p class="text-muted">{said.hint}</p>{/if}
  </Notice>
{/if}
