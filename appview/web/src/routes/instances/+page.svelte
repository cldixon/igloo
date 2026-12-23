<script lang="ts">
  import { EmptyState, hostOf } from "@igloo/ui";
  import { ownerPath } from "$lib/paths.ts";

  let { data } = $props();
</script>

<svelte:head><title>Instances · igloo</title></svelte:head>

<div class="grid gap-6">
  <div class="grid gap-2">
    <h1 class="text-page font-semibold">Instances</h1>
    <p class="max-w-reading text-muted">
      An instance is an owner's own server: it publishes their datasets and hands out their files.
      These belong to people with datasets on this site.
    </p>
  </div>
  {#if data.instances.length === 0}
    <EmptyState title="No instances yet">
      {#snippet action()}<a href="/deploy">Run one</a>{/snippet}
    </EmptyState>
  {:else}
    <div class="table-scroll">
      <table class="table">
        <thead>
          <tr><th scope="col">instance</th><th scope="col">owner</th><th scope="col">about</th></tr>
        </thead>
        <tbody>
          {#each data.instances as i (`${i.did} ${i.url}`)}
            <tr>
              <td class="min-w-40">
                <a href={i.url} rel="nofollow noopener">{i.name}</a>
                <div class="data text-muted">{hostOf(i.url)}</div>
              </td>
              <td class="break-all"><a href={ownerPath(i)}>{i.handle ?? i.did}</a></td>
              <td class="max-w-sm">{i.description ?? ""}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
