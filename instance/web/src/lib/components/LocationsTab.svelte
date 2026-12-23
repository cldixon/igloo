<script lang="ts">
  import { Button, Loading, MetaList, Section } from "@igloo/ui";
  import type { Dataset, DatasetRecord } from "@igloo/shared";
  import { instance } from "$lib/instance.svelte";
  import { page } from "$app/state";

  /** Where the dataset's record says its files can be had. */
  let { dataset, account, name }: { dataset: Dataset; account: { did: string }; name: string } =
    $props();

  type Location = DatasetRecord["locations"][number];
  const KINDS: Record<string, string> = { https: "public storage", gate: "this instance" };

  /** A public record can be read like anyone reads it; that shows mirrors too. */
  async function published(): Promise<Location[] | null> {
    if (dataset.private || dataset.state !== "published") return null;
    const res = await fetch(
      `/igloo/v1/datasets/${encodeURIComponent(account.did)}/${dataset.slug}`,
    );
    if (!res.ok) return null;
    return ((await res.json()) as { dataset: DatasetRecord }).dataset.locations;
  }
  /** What this instance writes into the record. */
  let own = $derived<Location[]>([
    ...(instance.detail?.storage.publicUrl && !dataset.private
      ? [{ type: "https" as const, url: instance.detail.storage.publicUrl }]
      : []),
    { type: "gate", url: page.data.status.url },
  ]);
  const kind = (l: Location) =>
    l.type === "gate" && l.url !== page.data.status.url ? "another instance" : KINDS[l.type];
</script>

<div class="grid gap-8">
  <Section
    title="Where the files are"
    description="In the order igloo tries them. Wherever a file comes from, igloo checks it against its published hash."
  >
    {#await published()}
      <Loading />
    {:then found}
      <MetaList
        rows={(found ?? own).map((l, i) => ({
          label: `${i + 1}. ${kind(l)}`,
          value: l.url,
          mono: true,
        }))}
      />
      {#if !found && dataset.state === "published"}
        <p class="text-meta text-muted">
          Mirrors of a private dataset, if you added any, aren't shown here.
        </p>
      {:else if dataset.state !== "published"}
        <p class="text-meta text-muted">This is what its record will say once it is published.</p>
      {/if}
    {:catch}
      <p class="text-muted">Couldn't read the published record. Reload to try again.</p>
    {/await}
  </Section>
  <Section
    title="Mirrors"
    description="A copy in another bucket keeps the dataset available when this one isn't."
  >
    <p class="max-w-reading text-meta">Make the copy with the igloo command:</p>
    <pre
      class="max-w-reading overflow-x-auto bg-sunken p-3 data">igloo mirror {name} --to s3://other-bucket/folder</pre>
    <div class="grid justify-items-start gap-1">
      <Button disabled aria-describedby="mirror-note">Add a mirror location</Button>
      <p id="mirror-note" class="max-w-reading text-meta text-muted">
        Listing a copy as a location can't be done from the console yet. The instance's tool API can
        (<code>POST /igloo/v1/locations</code>, with a publishing token).
      </p>
    </div>
  </Section>
</div>
