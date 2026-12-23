<script lang="ts">
  import {
    Button,
    EmptyState,
    Field,
    Loading,
    LoadSnippet,
    Notice,
    Section,
    plural,
  } from "@igloo/ui";
  import type { Dataset, Member } from "@igloo/shared";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import { changeMembers, getMembers, type Members } from "$lib/api";
  import { duration, nameOf } from "$lib/text";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Problem from "./Problem.svelte";

  /** Who can read a private dataset. */
  let { dataset }: { dataset: Dataset } = $props();

  let list = $state<Members | null>(null);
  let error = $state<unknown>(null);
  let people = $state("");
  let busy = $state(false);
  let done = $state<string | null>(null);
  let removing = $state<Member | null>(null);
  let owner = $derived(page.data.status.account);

  onMount(async () => {
    if (!dataset.latest) return;
    try {
      list = await getMembers(dataset.slug);
    } catch (e) {
      error = e;
    }
  });

  async function add(event: SubmitEvent) {
    event.preventDefault();
    const wanted = people
      .split(/[\s,;]+/)
      .map((p) => p.replace(/^@/, ""))
      .filter(Boolean);
    if (wanted.length === 0) return;
    busy = true;
    error = null;
    done = null;
    const before = list?.members.length ?? 0;
    try {
      list = await changeMembers(dataset.slug, { add: wanted });
      const added = list.members.length - before;
      done =
        added > 0 ? `Added ${plural(added, "person", "people")}.` : "They could read it already.";
      people = "";
    } catch (e) {
      error = e;
    }
    busy = false;
  }

  async function remove(member: Member) {
    list = await changeMembers(dataset.slug, { remove: [member.did] });
    done = `${nameOf(member)} can't get new links any more.`;
  }
</script>

{#snippet limits({ linkSeconds, recordSeconds }: Members["limits"])}
  <ul class="grid max-w-reading list-disc gap-1 pl-5 text-meta">
    <li>New links stop at once.</li>
    <li>Links they already have work for up to {duration(linkSeconds)}.</li>
    <li>
      The dataset's description and versions stay readable to them for up to {duration(
        recordSeconds,
      )}.
    </li>
    <li>What they downloaded is theirs to keep.</li>
  </ul>
{/snippet}

{#if !dataset.latest && dataset.state === "draft"}
  <EmptyState title="Publish it first">
    The list of people starts with the first version. Until you add someone, only you can read it.
  </EmptyState>
{:else}
  <div class="grid gap-8">
    <Section
      title="People who can read this"
      description="Besides you. The list is kept in your own account, and is asked every time someone reads."
    >
      <form class="flex max-w-reading flex-wrap items-end gap-3" onsubmit={add}>
        <div class="min-w-48 flex-1">
          <Field label="Add by handle">
            <input
              class="input"
              name="people"
              bind:value={people}
              placeholder="sam.bsky.social"
              autocapitalize="none"
              autocomplete="off"
              spellcheck="false"
            />
          </Field>
        </div>
        <Button type="submit" variant="primary" disabled={busy || !people.trim() || !list}
          >{busy ? "Adding…" : "Add"}</Button
        >
      </form>
      <Problem {error} />
      {#if done}<Notice tone="success">{done}</Notice>{/if}
      {#if !list}
        {#if !error}<Loading />{/if}
      {:else if list.members.length === 0}
        <p class="text-muted">Nobody yet. Only you can read it.</p>
      {:else}
        <ul class="max-w-reading border-t border-line-soft">
          {#each list.members as m (m.did)}
            <li
              class="flex items-center justify-between gap-3 border-b border-line-soft py-2"
              data-member={nameOf(m)}
            >
              <span class="min-w-0"
                ><span class="block break-all">{nameOf(m)}</span>
                {#if m.handle}<span class="block data break-all text-muted">{m.did}</span
                  >{/if}</span
              >
              <Button size="sm" onclick={() => (removing = m)}
                >Remove<span class="sr-only"> {nameOf(m)}</span></Button
              >
            </li>
          {/each}
        </ul>
      {/if}
    </Section>
    {#if list}
      <Section title="When you remove someone">{@render limits(list.limits)}</Section>
      <Section title="How they load it">
        <div class="max-w-reading">
          <LoadSnippet
            snippets={[
              {
                label: "Command line",
                code: `igloo login their.handle\nigloo get ${owner ? nameOf(owner) : ""}/${dataset.slug}`,
              },
            ]}
          />
        </div>
      </Section>
    {/if}
  </div>
{/if}

<ConfirmDialog
  bind:open={() => removing !== null, (open) => !open && (removing = null)}
  title="Remove {removing ? nameOf(removing) : ''}?"
  action="Remove"
  onconfirm={() => remove(removing!)}
>
  {#if list}{@render limits(list.limits)}{/if}
</ConfirmDialog>
