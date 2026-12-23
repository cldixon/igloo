<script lang="ts">
  import { goto } from "$app/navigation";
  import { Button, Section, plural } from "@igloo/ui";
  import type { Dataset, DatasetDetail, Status } from "@igloo/shared";
  import { deleteDataset, unpublish } from "$lib/api";
  import type { uploadsOf } from "$lib/uploads.svelte";
  import { duration } from "$lib/text";
  import { instance } from "$lib/instance.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";

  /** Taking a dataset back. */
  let {
    dataset,
    status,
    uploads,
    onchange,
  }: {
    dataset: Dataset;
    status: Status;
    uploads: ReturnType<typeof uploadsOf>;
    onchange: (detail: DatasetDetail) => void;
  } = $props();

  let unpublishing = $state(false);
  let deleting = $state(false);
  let links = $derived(duration(instance.detail?.linkSeconds ?? 300));
</script>

<div class="grid gap-8">
  <Section title="Who can read it">
    <p class="max-w-reading">
      This dataset is <strong>{dataset.private ? "private" : "public"}</strong>.
      {#if dataset.state === "published"}
        That is fixed while it is published. To change it, unpublish, choose again under Details,
        and publish.
      {:else}
        You can change that under <a href="?tab=details">Details</a> until you publish.
      {/if}
    </p>
  </Section>
  {#if dataset.state === "published"}
    <Section title="Unpublish">
      <p class="max-w-reading">
        Deletes its records from your account, so its name stops working. The files stay in your
        bucket, and you can publish again.
      </p>
      <div><Button onclick={() => (unpublishing = true)}>Unpublish…</Button></div>
    </Section>
  {:else}
    <Section title="Delete">
      <p class="max-w-reading">
        Forget this dataset{dataset.private ? " and the list of people who could read it" : ""}.
        Files that were published stay in your bucket.
      </p>
      <div><Button onclick={() => (deleting = true)}>Delete…</Button></div>
    </Section>
  {/if}
</div>

<ConfirmDialog
  bind:open={unpublishing}
  title="Unpublish {dataset.slug}?"
  action="Unpublish"
  typed={dataset.slug}
  onconfirm={async () => onchange(await unpublish(dataset.slug))}
>
  <ul class="grid list-disc gap-1 pl-5">
    <li>
      The records of {dataset.latest ? plural(dataset.latest.version, "version") : "its versions"} are
      deleted from your account. Anything that loads this name fails from then on.
    </li>
    <li>Links given out already work for up to {links}.</li>
    <li>The files stay in your bucket{status.mode === "multi" ? "'s folder here" : ""}.</li>
    <li>What people downloaded, and copies others keep, aren't affected.</li>
  </ul>
</ConfirmDialog>
<ConfirmDialog
  bind:open={deleting}
  title="Delete {dataset.slug}?"
  action="Delete"
  typed={dataset.slug}
  onconfirm={async () => {
    uploads.clear();
    await deleteDataset(dataset.slug);
    await goto("/admin");
  }}
>
  <p>
    Its description, and any version in preparation, are gone for good. Files of published versions
    stay in your bucket.
  </p>
</ConfirmDialog>
