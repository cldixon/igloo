<script lang="ts">
  import { page } from "$app/state";
  import { Button, Field, Notice, Section } from "@igloo/ui";
  import type { Dataset, DatasetDetail, Status } from "@igloo/shared";
  import { changeLocations } from "$lib/api";
  import { instance } from "$lib/instance.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Problem from "./Problem.svelte";

  /** Where the dataset's record says its files can be had. */
  let {
    dataset,
    status,
    name,
    onchange,
  }: {
    dataset: Dataset;
    status: Status;
    name: string;
    onchange: (detail: DatasetDetail) => void;
  } = $props();

  type Location = NonNullable<Dataset["locations"]>[number];

  /** What this instance will write into the record. */
  let own = $derived<Location[]>([
    ...(instance.detail?.storage.publicUrl && !dataset.private
      ? [{ type: "https" as const, url: instance.detail.storage.publicUrl, own: true }]
      : []),
    { type: "gate", url: page.data.status.url, own: true },
  ]);
  let published = $derived(dataset.state === "published");
  let locations = $derived(published ? (dataset.locations ?? own) : own);
  let mayChange = $derived(published && !!status.account?.uploads);
  const kind = (l: Location) =>
    l.type === "gate"
      ? l.own
        ? "this instance"
        : "another instance"
      : l.own
        ? "this instance's public storage"
        : "public storage";

  let type = $state<"https" | "gate">("https");
  /** Files in public storage are open to anyone, so a private dataset can't be there. */
  let wanted = $derived(dataset.private ? "gate" : type);
  let url = $state("");
  let busy = $state(false);
  let error = $state<unknown>(null);
  let done = $state<string | null>(null);
  let removing = $state<Location | null>(null);

  async function add(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = null;
    done = null;
    try {
      onchange(await changeLocations(dataset.slug, { add: [{ type: wanted, url: url.trim() }] }));
      done = "Added. The dataset's record lists it from now on.";
      url = "";
    } catch (e) {
      error = e;
    }
    busy = false;
  }

  async function remove(location: Location) {
    onchange(await changeLocations(dataset.slug, { remove: [location.url] }));
    done = "Removed from the dataset's record. The copy itself is untouched.";
  }
</script>

<div class="grid gap-8">
  <Section
    title="Where the files are"
    description="In the order igloo tries them. Wherever a file comes from, igloo checks it against its published hash."
  >
    <ol class="max-w-reading border-t border-line-soft">
      {#each locations as l (l.url + l.type)}
        <li
          class="flex items-center justify-between gap-3 border-b border-line-soft py-2"
          data-location={l.url}
        >
          <span class="min-w-0">
            <span class="block text-meta text-muted">{kind(l)}</span>
            <span class="block data break-all">{l.url}</span>
          </span>
          {#if mayChange && !l.own}
            <Button size="sm" onclick={() => (removing = l)}
              >Remove<span class="sr-only"> {l.url}</span></Button
            >
          {/if}
        </li>
      {/each}
    </ol>
    {#if done}<Notice tone="success">{done}</Notice>{/if}
    {#if !published}
      <p class="text-meta text-muted">This is what its record will say once it is published.</p>
    {/if}
  </Section>
  <Section
    title="Mirrors"
    description="A copy in another bucket keeps the dataset available when this one isn't."
  >
    <p class="max-w-reading text-meta">First make the copy, with the igloo command:</p>
    <pre
      class="max-w-reading overflow-x-auto bg-sunken p-3 data">igloo mirror {name} --to s3://other-bucket/folder</pre>
    {#if !published}
      <p class="max-w-reading text-meta text-muted">
        Once the dataset is published, you can list the copy here.
      </p>
    {:else if mayChange}
      <form class="grid max-w-reading gap-4" onsubmit={add}>
        <p class="text-meta">Then list it, so that everyone's igloo can find it:</p>
        {#if dataset.private}
          <p class="text-meta text-muted">
            A private dataset can only be at another instance, which asks who is reading. Public
            storage would open its files to anyone.
          </p>
        {:else}
          <fieldset class="grid gap-2">
            <legend class="mb-1 text-meta">What is there</legend>
            <label class="check"
              ><input type="radio" name="location-type" value="https" bind:group={type} />
              <span>A folder in public storage, with the same files in it</span></label
            >
            <label class="check"
              ><input type="radio" name="location-type" value="gate" bind:group={type} />
              <span>Another igloo instance</span></label
            >
          </fieldset>
        {/if}
        <Field
          label="Address"
          hint="Igloo doesn't check it now. Whoever loads the dataset checks every file they get."
        >
          <input
            class="input data"
            type="url"
            name="location"
            bind:value={url}
            required
            placeholder={wanted === "gate"
              ? "https://data.example.org"
              : "https://mirror.example.org/folder"}
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
        </Field>
        <Problem {error} title="Not added" />
        <div>
          <Button type="submit" variant="primary" disabled={busy || !url.trim()}
            >{busy ? "Adding…" : "Add location"}</Button
          >
        </div>
      </form>
    {/if}
  </Section>
</div>

<ConfirmDialog
  bind:open={() => removing !== null, (open) => !open && (removing = null)}
  title="Remove this location?"
  action="Remove"
  onconfirm={() => remove(removing!)}
>
  <p class="data break-all">{removing?.url}</p>
  <p>Igloo stops looking there. The files stay where they are, and you can add it again.</p>
</ConfirmDialog>
