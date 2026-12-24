<script lang="ts">
  import DatasetPage from "$lib/components/DatasetPage.svelte";

  let { data } = $props();
</script>

<DatasetPage
  at={data.at}
  dataset={data.dataset}
  instance={data.instance.name}
  owner={data.auth.signedIn}
/>
