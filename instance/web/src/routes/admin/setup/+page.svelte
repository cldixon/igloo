<script lang="ts">
  import { Button, PageHeader } from "@igloo/ui";
  import SelfTest from "$lib/components/SelfTest.svelte";
  import UploadsOff from "$lib/components/UploadsOff.svelte";

  let { data } = $props();
  let running = $state(false);
</script>

<svelte:head><title>Setting up</title></svelte:head>

<div class="grid max-w-reading gap-6">
  <PageHeader
    title="This instance is yours"
    description="It now tests itself: that it can use your bucket, that links to files work, and that private data stays private."
  />
  <UploadsOff status={data.status} />
  {#if data.status.account?.uploads}<SelfTest auto bind:running />{/if}
  <p>
    <Button href="/admin" variant={running ? "default" : "primary"}>Go to your datasets</Button>
  </p>
  <p class="text-meta text-muted">You can run these tests again at any time in Settings.</p>
</div>
