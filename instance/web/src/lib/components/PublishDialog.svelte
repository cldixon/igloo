<script lang="ts">
  import { invalidate } from "$app/navigation";
  import { Button, Dialog, Field, Notice, formatBytes, plural } from "@igloo/ui";
  import type { DatasetDetail, Published, Status, Terms } from "@igloo/shared";
  import { acceptTerms, ApiError, changeDataset, getTerms, publish } from "$lib/api";
  import { describeDiff, type Diff } from "$lib/diff";
  import { instance } from "$lib/instance.svelte";
  import { nameOf } from "$lib/text";
  import LicenseField from "./LicenseField.svelte";
  import Problem from "./Problem.svelte";
  import TermsField from "./TermsField.svelte";

  /** What publishing will do, in full, before it is done. */
  let {
    open = $bindable(false),
    detail,
    next,
    diff,
    name,
    status,
    measuring,
    onpublished,
  }: {
    open?: boolean;
    detail: DatasetDetail;
    next: number;
    diff: Diff;
    name: string;
    status: Status;
    /** How many files are still being measured in this browser. */
    measuring: number;
    onpublished: (published: Published) => Promise<void>;
  } = $props();

  let note = $state("");
  let license = $state("");
  let accepted = $state(false);
  let busy = $state(false);
  let error = $state<unknown>(null);

  let d = $derived(detail.dataset);
  let account = $derived(status.account!);
  let files = $derived(detail.draft?.files ?? []);
  let bytes = $derived(files.reduce((sum, f) => sum + f.size, 0));
  let first = $derived(d.state !== "published");
  let needsLicense = $derived(status.mode === "multi" && !d.license);
  let needsTerms = $derived(account.termsNeeded);
  let egress = $derived(instance.warning("s3-egress"));
  let same = $derived(
    !!d.latest &&
      diff.changes.size > 0 &&
      diff.counts.unchanged === diff.changes.size &&
      diff.removed.length === 0,
  );

  let terms = $state.raw<Terms | null>(null);
  let termsError = $state<unknown>(null);

  $effect(() => {
    if (!open) error = null;
  });
  $effect(() => {
    if (open && needsTerms && !terms) void readTerms();
  });
  async function readTerms() {
    accepted = false;
    termsError = null;
    try {
      terms = await getTerms();
    } catch (e) {
      termsError = e;
    }
  }

  async function go(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = null;
    try {
      if (needsTerms && accepted && terms) {
        await acceptTerms(terms.version);
        await invalidate("igloo:session");
      }
      if (needsLicense) await changeDataset(d.slug, { license: license.trim() });
      const result = await publish(d.slug, {
        private: d.private,
        ...(note.trim() && { note: note.trim() }),
      });
      note = "";
      open = false;
      await onpublished(result);
    } catch (e) {
      error = e;
      if (e instanceof ApiError && e.code === "TermsChanged") await readTerms();
      // Accepted before, but the terms changed since this page was loaded.
      if (e instanceof ApiError && e.code === "TermsNeeded") {
        terms = null;
        await invalidate("igloo:session");
      }
    }
    busy = false;
  }
</script>

<Dialog bind:open title="Publish version {next}?">
  <form class="grid gap-4" onsubmit={go}>
    <div class="grid gap-1">
      <p class="data break-all">{name}@{next}</p>
      <p class="data text-muted">
        {plural(files.length, "file")} · {formatBytes(bytes)}{d.latest
          ? ` · ${describeDiff(diff)}`
          : ""}
      </p>
    </div>
    <ul class="grid list-disc gap-1 pl-5 text-meta">
      {#if d.private}
        <li>
          Only you and the people you add can read it. It is access-controlled, not encrypted by
          igloo.
        </li>
        <li>Its description and versions are written to a private space in your account.</li>
      {:else}
        <li>Anyone can find it and download it.</li>
        <li>
          Its description and this version are written to your account, {nameOf(account)}, where
          everyone can read them.
        </li>
      {/if}
      {#if first}<li>
          It stays {d.private ? "private" : "public"}: that can't be changed while it is published.
        </li>{/if}
      <li>A published version never changes. To correct something, publish another one.</li>
    </ul>
    {#if same}<Notice>These are exactly the files of version {d.latest!.version}.</Notice>{/if}
    {#if measuring > 0}
      <Notice>
        The columns of {plural(measuring, "file")} are still being counted. Published now, this version
        won't list them.
      </Notice>
    {/if}
    {#if egress}<Notice title="Downloads will cost you money">{egress.message}</Notice>{/if}
    <Field label="What changed (optional)">
      <textarea class="input" name="note" bind:value={note} maxlength="1000" rows="2"></textarea>
    </Field>
    {#if needsLicense}<LicenseField bind:value={license} required />{/if}
    {#if needsTerms}
      <Problem error={termsError} title="Couldn't load this site's terms" />
      {#if terms}<TermsField {terms} bind:accepted />{/if}
    {/if}
    <Problem {error} title="Not published" />
    <div class="flex flex-wrap justify-end gap-2">
      <Button onclick={() => (open = false)}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={busy || (needsTerms && !terms)}
        >{busy ? "Publishing…" : `Publish version ${next}`}</Button
      >
    </div>
  </form>
</Dialog>
