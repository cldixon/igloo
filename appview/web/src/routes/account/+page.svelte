<script lang="ts">
  import { MetaList, Notice, plural } from "@igloo/ui";
  import { ownerPath } from "$lib/paths.ts";

  let { data } = $props();
  let viewer = $derived(data.viewer!);
</script>

<svelte:head><title>Account · igloo</title></svelte:head>

<div class="grid max-w-reading gap-6">
  <h1 class="text-page font-semibold">{viewer.handle ? `@${viewer.handle}` : "Account"}</h1>
  <MetaList
    rows={[
      { label: "DID", value: viewer.did, mono: true },
      { label: "Published", value: `${plural(data.published, "dataset")} found on the network` },
    ]}
  />
  {#if data.listing === "approved"}
    <Notice tone="success" title="Your datasets are listed">
      <a href={ownerPath(viewer)}>Your page</a> shows what people see.
    </Notice>
  {:else if data.listing === "not listed"}
    <Notice title="Your datasets are not listed on this site">
      They still load from your own instance. See the <a href="/policy">content policy</a>.
    </Notice>
  {:else if data.published > 0}
    <Notice title="Waiting to be looked at">
      New publishers are looked at once before their datasets are listed. Until then, anyone you
      give a dataset's name to can already load it.
    </Notice>
  {:else}
    <Notice title="Nothing published yet">
      <a href="/deploy">How to publish a dataset</a>
    </Notice>
  {/if}
</div>
