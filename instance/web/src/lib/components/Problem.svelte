<script lang="ts">
  import { Notice } from "@igloo/ui";
  import { explain } from "$lib/api";

  /** Something failed: what happened, and what to do, in words. Nothing without an error. */
  let { error, title }: { error: unknown; title?: string } = $props();
</script>

{#if error}<Notice tone="error" {title}>{explain(error)}</Notice>{/if}
