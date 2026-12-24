<script lang="ts">
  import DatasetPage from "$lib/components/DatasetPage.svelte";

  let { data } = $props();
</script>

<!-- The address is the secret, so other sites aren't told it. -->
<svelte:head
  ><meta name="referrer" content="no-referrer" /><meta
    name="robots"
    content="noindex"
  /></svelte:head
>

<DatasetPage
  at={data.at}
  dataset={data.dataset}
  instance={data.instance.name}
  owner={false}
  shared
/>
