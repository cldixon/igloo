<script lang="ts">
  import { beforeNavigate } from "$app/navigation";
  import { Button, Field, Markdown, Notice } from "@igloo/ui";
  import { tag as tagSchema, utf8Length } from "@igloo/lexicon";
  import type { DatasetDetail, Status } from "@igloo/shared";
  import { aiDraft, changeDataset, type MetaChange } from "$lib/api";
  import LicenseField from "./LicenseField.svelte";
  import Problem from "./Problem.svelte";
  import VisibilityField from "./VisibilityField.svelte";

  /** What people read about a dataset. Changes go live at once when it is published. */
  let {
    detail,
    status,
    onchange,
  }: {
    detail: DatasetDetail;
    status: Status;
    onchange: (detail: DatasetDetail) => void;
  } = $props();

  const MAX_README_BYTES = 50_000;
  let d = $derived(detail.dataset);

  // The form is a copy. It isn't replaced when the page refreshes under it.
  // svelte-ignore state_referenced_locally
  let title = $state(d.title ?? "");
  // svelte-ignore state_referenced_locally
  let description = $state(d.description ?? "");
  // svelte-ignore state_referenced_locally
  let license = $state(d.license ?? "");
  // svelte-ignore state_referenced_locally
  let tags = $state(d.tags.join(", "));
  // svelte-ignore state_referenced_locally
  let readme = $state(d.readme ?? "");
  // svelte-ignore state_referenced_locally
  let isPrivate = $state(d.private);

  let preview = $state(false);
  let busy = $state(false);
  let saved = $state(false);
  let error = $state<unknown>(null);
  let drafting = $state(false);
  let draftError = $state<unknown>(null);
  let suggested = $state(false);

  let tagList = $derived([
    ...new Set(
      tags
        .split(/[,\s]+/)
        .map((t) => t.replace(/^#/, "").toLowerCase())
        .filter(Boolean),
    ),
  ]);
  let badTag = $derived(tagList.find((t) => !tagSchema.safeParse(t).success));
  let tagProblem = $derived(
    badTag
      ? `"${badTag}" can't be a tag: use lowercase letters and numbers joined by dashes, at most 40.`
      : tagList.length > 20
        ? "At most 20 tags."
        : null,
  );
  let readmeBytes = $derived(utf8Length(readme));
  let readmeProblem = $derived(
    readmeBytes > MAX_README_BYTES
      ? `It is ${(readmeBytes - MAX_README_BYTES).toLocaleString("en-US")} bytes too long. Put the rest in a file of the dataset.`
      : null,
  );

  let change = $derived.by(() => {
    const next: MetaChange & { private?: boolean } = {};
    const text = (value: string) => value.trim() || null;
    if (text(title) !== (d.title ?? null)) next.title = text(title);
    if (text(description) !== (d.description ?? null)) next.description = text(description);
    if (text(license) !== (d.license ?? null)) next.license = text(license);
    if (tagList.join() !== d.tags.join()) next.tags = tagList.length ? tagList : null;
    if ((readme.trim() ? readme : null) !== (d.readme ?? null))
      next.readme = readme.trim() ? readme : null;
    if (d.state !== "published" && isPrivate !== d.private) next.private = isPrivate;
    return next;
  });
  let dirty = $derived(Object.keys(change).length > 0);

  $effect(() => {
    if (dirty) saved = false;
  });

  beforeNavigate(({ willUnload, cancel, to, from }) => {
    if (!dirty || busy) return;
    if (willUnload) return cancel();
    if (to?.url.href === from?.url.href) return;
    if (!confirm("Leave without saving your changes?")) cancel();
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (tagProblem || readmeProblem || !dirty) return;
    busy = true;
    error = null;
    try {
      onchange(await changeDataset(d.slug, change));
      saved = true;
      suggested = false;
    } catch (e) {
      error = e;
    }
    busy = false;
  }

  async function draft() {
    if (
      (description.trim() || tags.trim() || readme.trim()) &&
      !confirm("Replace what is in the description, tags and README with a suggestion?")
    )
      return;
    drafting = true;
    draftError = null;
    try {
      const { draft } = await aiDraft(d.slug);
      ({ description, readme } = draft);
      tags = draft.tags.join(", ");
      suggested = true;
      preview = false;
    } catch (e) {
      draftError = e;
    }
    drafting = false;
  }
  let canDraft = $derived(
    !!status.account?.ai &&
      (!!d.latest || (detail.draft?.files.some((f) => f.status === "ready") ?? false)),
  );
</script>

<form class="grid max-w-reading gap-5" onsubmit={save}>
  <p class="text-meta text-muted">
    {#if d.state === "published"}
      {d.private ? "The people you share it with" : "Everyone"} will see changes as soon as you save.
      No new version is made.
    {:else}
      Everything here is optional{status.mode === "multi" ? ", except the licence" : ""}, and can be
      changed later.
    {/if}
  </p>
  {#if canDraft}
    <div class="grid gap-1">
      <div>
        <Button size="sm" onclick={draft} disabled={drafting}
          >{drafting ? "Writing a draft…" : "Draft with AI"}</Button
        >
      </div>
      <p class="text-meta text-muted">
        Suggests a description, tags and README. File names, column names and what you wrote here
        are sent to Anthropic; the files' contents aren't.
      </p>
      <Problem error={draftError} />
      {#if suggested}<Notice title="A suggestion, not saved yet">
          Check it: it was written from names and column types alone.
        </Notice>{/if}
    </div>
  {/if}
  <Field label="Title"
    ><input class="input" name="title" bind:value={title} maxlength="200" /></Field
  >
  <Field label="Description" hint="A sentence or two, for lists and search results.">
    <textarea class="input" name="description" bind:value={description} maxlength="3000" rows="3"
    ></textarea>
  </Field>
  <LicenseField bind:value={license} required={status.mode === "multi"} />
  <Field
    label="Tags"
    error={tagProblem}
    hint="Separate them with commas, as in water, time-series."
  >
    <input
      class="input"
      name="tags"
      bind:value={tags}
      autocapitalize="none"
      autocomplete="off"
      spellcheck="false"
    />
  </Field>
  <div class="grid gap-1">
    <div class="flex items-baseline justify-between gap-3 text-meta">
      <label for="readme">README</label>
      <button
        type="button"
        class="underline underline-offset-2"
        aria-pressed={preview}
        onclick={() => (preview = !preview)}>{preview ? "Edit" : "Preview"}</button
      >
    </div>
    {#if preview}
      <div class="min-h-40 border border-line-soft p-3">
        {#if readme.trim()}<Markdown text={readme} />{:else}<p class="text-muted">Empty.</p>{/if}
      </div>
    {:else}
      <textarea
        id="readme"
        class="input code"
        name="readme"
        bind:value={readme}
        rows="14"
        aria-describedby="readme-hint"
        aria-invalid={readmeProblem !== null}></textarea>
    {/if}
    <span id="readme-hint" class="text-meta text-muted"
      >Markdown. How the data was made, what the columns mean, what to watch out for. Pictures show
      as links.</span
    >
    {#if readmeProblem}<span class="text-meta font-semibold" role="alert">{readmeProblem}</span
      >{/if}
  </div>
  {#if d.state !== "published"}<VisibilityField bind:value={isPrivate} />{/if}
  <Problem {error} title="Not saved" />
  <div class="flex flex-wrap items-center gap-3">
    <Button
      type="submit"
      variant="primary"
      disabled={busy || !dirty || !!tagProblem || !!readmeProblem}
      >{busy ? "Saving…" : "Save"}</Button
    >
    <span role="status" class="text-meta text-muted"
      >{saved ? "Saved." : dirty ? "Not saved yet." : ""}</span
    >
  </div>
</form>
