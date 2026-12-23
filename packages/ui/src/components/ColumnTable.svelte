<script lang="ts">
  /** A dataset's columns: name and DuckDB type, as measured from its files. */
  let {
    columns,
    href,
  }: {
    columns: { name: string; type: string }[];
    /** Where a column's name links to, such as a search for it. */
    href?: (name: string) => string;
  } = $props();
</script>

<div class="table-scroll">
  <table class="table data-table max-w-reading">
    <thead><tr><th scope="col">column</th><th scope="col">type</th></tr></thead>
    <tbody>
      {#each columns as c, i (i)}
        <tr>
          <td class="break-all"
            >{#if href}<a href={href(c.name)}>{c.name}</a>{:else}{c.name}{/if}</td
          >
          <td class="text-muted break-all">{c.type}</td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
