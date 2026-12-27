<script lang="ts">
  import { page } from "$app/state";
  import { Button, EmptyState } from "@igloo/ui";

  let missing = $derived(page.status === 404);
</script>

<svelte:head><title>{missing ? "Not found" : "Something went wrong"}</title></svelte:head>

<EmptyState level={1} title={missing ? "Not found" : "Something went wrong"}>
  {missing
    ? "There is nothing at this address. It may be private, or it may have been renamed or removed."
    : (page.error?.message ?? "")}
  {#snippet action()}
    {#if missing}
      <Button href="/">Go to the front page</Button>
    {:else}
      <Button onclick={() => location.reload()}>Try again</Button>
    {/if}
  {/snippet}
</EmptyState>
