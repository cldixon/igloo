<script lang="ts">
  import type { Snippet } from "svelte";
  import { Button, Dialog, Field } from "@igloo/ui";
  import Problem from "./Problem.svelte";

  /** Ask before doing something hard to undo. With `typed`, that has to be typed first. */
  let {
    open = $bindable(false),
    title,
    action,
    typed,
    onconfirm,
    children,
  }: {
    open?: boolean;
    title: string;
    /** What the button says. */
    action: string;
    typed?: string;
    /** Closes the dialog when it succeeds; shows what went wrong when it throws. */
    onconfirm: () => Promise<unknown>;
    children?: Snippet;
  } = $props();

  let written = $state("");
  let busy = $state(false);
  let error = $state<unknown>(null);
  let ready = $derived(!typed || written.trim() === typed);

  $effect(() => {
    if (open) return;
    written = "";
    error = null;
  });

  async function confirm(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    busy = true;
    error = null;
    try {
      await onconfirm();
      open = false;
    } catch (e) {
      error = e;
    }
    busy = false;
  }
</script>

<Dialog bind:open {title}>
  <form class="grid gap-4" onsubmit={confirm}>
    {#if children}<div class="grid gap-2 text-meta">{@render children()}</div>{/if}
    {#if typed}
      <Field label={`Type ${typed} to confirm`}>
        <input
          class="input data"
          name="confirm"
          bind:value={written}
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
        />
      </Field>
    {/if}
    <Problem {error} />
    <div class="flex flex-wrap justify-end gap-2">
      <Button onclick={() => (open = false)}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={!ready || busy}
        >{busy ? "Working…" : action}</Button
      >
    </div>
  </form>
</Dialog>
