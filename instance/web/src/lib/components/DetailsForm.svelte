<script lang="ts">
  import { goto } from "$app/navigation";
  import { slug as slugShape, type DatasetDetail, type UpdateDataset } from "@igloo/api";
  import { Button, Field, Markdown, Notice } from "@igloo/ui";
  import { updateDataset } from "$lib/api";
  import { toTags } from "$lib/text";
  import Problem from "./Problem.svelte";

  /** What a dataset says about itself. */
  let { dataset: d, onsaved }: { dataset: DatasetDetail; onsaved: () => Promise<void> } = $props();

  // Another dataset gets another form (see the {#key} around it), so these start from this one.
  const from = (d: DatasetDetail) => ({
    slug: d.slug,
    title: d.title ?? "",
    description: d.description ?? "",
    license: d.license ?? "",
    tags: d.tags.join(", "),
    readme: d.readmeFrom === "igloo" ? (d.readme ?? "") : "",
  });
  // svelte-ignore state_referenced_locally
  let was = $state(from(d));
  // svelte-ignore state_referenced_locally
  let form = $state(from(d));
  // svelte-ignore state_referenced_locally
  let writing = $state(d.readmeFrom !== "bucket");
  let preview = $state(false);

  let slugProblem = $derived.by(() => {
    const parsed = slugShape.safeParse(form.slug);
    return parsed.success ? null : `${parsed.error.issues[0]!.message}.`;
  });
  let changed = $derived(JSON.stringify(form) !== JSON.stringify(was));
  let busy = $state(false);
  let saved = $state(false);
  let error = $state<unknown>(null);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || slugProblem) return;
    busy = true;
    error = null;
    const change: UpdateDataset = {};
    if (form.slug !== was.slug) change.slug = form.slug;
    for (const key of ["title", "description", "license"] as const) {
      if (form[key] !== was[key]) change[key] = form[key].trim() || null;
    }
    if (form.tags !== was.tags) change.tags = toTags(form.tags);
    if (form.readme !== was.readme) change.readme = form.readme.trim() ? form.readme : null;
    try {
      await updateDataset(was.slug, change);
      if (change.slug) return void (await goto(`/admin/d/${change.slug}`, { replaceState: true }));
      form.tags = change.tags?.join(", ") ?? form.tags;
      was = { ...form };
      saved = true;
      await onsaved();
    } catch (e) {
      error = e;
    }
    busy = false;
  }
</script>

<form class="grid max-w-reading gap-6" onsubmit={save} oninput={() => (saved = false)}>
  <Field label="Title" hint="What people see first. Without one, they see the name.">
    <input class="input" name="title" bind:value={form.title} maxlength="200" />
  </Field>
  <Field label="Description" hint="A sentence or two about what is in it.">
    <textarea
      class="input"
      name="description"
      rows="3"
      bind:value={form.description}
      maxlength="3000"></textarea>
  </Field>
  <div class="grid items-start gap-6 sm:grid-cols-2">
    <Field label="Tags" hint="With commas between them.">
      <input class="input" name="tags" bind:value={form.tags} placeholder="water, time-series" />
    </Field>
    <Field label="Licence" hint="What others may do with the data.">
      <input
        class="input"
        name="license"
        bind:value={form.license}
        list="licences"
        maxlength="100"
        placeholder="CC-BY-4.0"
      />
      <datalist id="licences">
        {#each ["CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "ODbL-1.0", "ODC-By-1.0", "PDDL-1.0", "MIT", "Apache-2.0"] as id (id)}
          <option value={id}></option>
        {/each}
      </datalist>
    </Field>
  </div>

  {#if !writing}
    <Notice title="The README comes from your bucket">
      Igloo shows the README.md in the folder. You can write another one here instead; the file
      stays as it is.
      {#snippet actions()}
        <Button
          size="sm"
          onclick={() => {
            form.readme = d.readme ?? "";
            writing = true;
          }}>Write one here</Button
        >
      {/snippet}
    </Notice>
  {:else}
    <div class="grid gap-2">
      <Field
        label="README"
        hint={d.readmeFrom === "bucket" || !d.readme
          ? "In Markdown: what each column means, where the data is from. Left empty, Igloo shows the folder's README.md if there is one."
          : "In Markdown. Clear it to show the folder's own README.md, if there is one."}
      >
        <textarea
          class={["input code", preview && "hidden"]}
          name="readme"
          rows="14"
          bind:value={form.readme}
          spellcheck="true"></textarea>
        {#if preview}
          <div class="min-h-60 rounded-input border border-line-soft p-5" data-testid="preview">
            {#if form.readme.trim()}<Markdown text={form.readme} />{:else}<p class="text-muted">
                Nothing written yet.
              </p>{/if}
          </div>
        {/if}
      </Field>
      <div>
        <Button size="sm" aria-pressed={preview} onclick={() => (preview = !preview)}
          >{preview ? "Keep writing" : "Preview"}</Button
        >
      </div>
    </div>
  {/if}

  <Field
    label="Name"
    hint={form.slug === was.slug
      ? `Its address is ${location.host}/${form.slug}`
      : `Its address becomes ${location.host}/${form.slug}. The old one stops working, for people and for code.`}
    error={slugProblem}
  >
    <input
      class="input data"
      name="slug"
      bind:value={form.slug}
      autocomplete="off"
      autocapitalize="none"
      spellcheck="false"
    />
  </Field>
  <Problem {error} title="Your changes weren't saved" />
  <div class="flex items-center gap-4">
    <Button type="submit" variant="primary" disabled={busy || !changed || !!slugProblem}
      >{busy ? "Saving…" : "Save changes"}</Button
    >
    <span role="status" class="text-meta text-muted">{saved && !changed ? "Saved." : ""}</span>
  </div>
</form>
