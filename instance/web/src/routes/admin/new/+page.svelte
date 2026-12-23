<script lang="ts">
  import { goto } from "$app/navigation";
  import { Breadcrumbs, Button, Field, PageHeader, Stepper } from "@igloo/ui";
  import { createDataset } from "$lib/api";
  import Problem from "$lib/components/Problem.svelte";
  import UploadsOff from "$lib/components/UploadsOff.svelte";
  import VisibilityField from "$lib/components/VisibilityField.svelte";
  import { canPublish, nameOf, slugProblem } from "$lib/text";

  let { data } = $props();
  let account = $derived(data.status.account!);

  let slug = $state("");
  let title = $state("");
  let isPrivate = $state(false);
  let touched = $state(false);
  let busy = $state(false);
  let error = $state<unknown>(null);
  // Say what is wrong while typing, but not that it is empty before anything was typed.
  let problem = $derived(slug || touched ? slugProblem(slug) : null);

  async function create(event: SubmitEvent) {
    event.preventDefault();
    touched = true;
    if (slugProblem(slug)) return;
    busy = true;
    error = null;
    try {
      await createDataset({
        slug,
        private: isPrivate,
        ...(title.trim() && { title: title.trim() }),
      });
      await goto(`/admin/d/${slug}`);
    } catch (e) {
      error = e;
      busy = false;
    }
  }
</script>

<svelte:head><title>New dataset</title></svelte:head>

<div class="grid max-w-reading gap-6">
  <PageHeader title="New dataset">
    {#snippet crumbs()}<Breadcrumbs
        items={[{ label: "datasets", href: "/admin" }, { label: "new" }]}
      />{/snippet}
  </PageHeader>
  <UploadsOff status={data.status} />
  {#if canPublish(data.status)}
    <Stepper
      steps={[
        { label: "name", state: "current" },
        { label: "files", state: "todo" },
        { label: "describe", state: "todo" },
        { label: "publish", state: "todo" },
      ]}
    />
    <form class="grid gap-5" onsubmit={create} novalidate>
      <Field label="Name" error={problem}>
        <input
          class="input data"
          name="slug"
          bind:value={slug}
          onblur={() => (touched = slug !== "")}
          aria-invalid={problem !== null}
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="river-levels"
        />
        {#snippet hint()}
          <span class="break-all"
            >People will load it as <span class="data"
              >{nameOf(account)}/{slug || "river-levels"}</span
            >.</span
          > It can't be renamed.
        {/snippet}
      </Field>
      <Field label="Title (optional)" hint="A few words for people. You can change it at any time.">
        <input class="input" name="title" bind:value={title} maxlength="200" />
      </Field>
      <VisibilityField bind:value={isPrivate} />
      <Problem {error} />
      <div class="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={busy}
          >{busy ? "Making it…" : "Continue to files"}</Button
        >
        <Button href="/admin">Cancel</Button>
      </div>
      <p class="text-meta text-muted">Nothing leaves this instance until you publish.</p>
    </form>
  {/if}
</div>
