<script lang="ts">
  import type { Snippet } from "svelte";
  import { Button, Dialog } from "@igloo/ui";
  import { ApiError } from "$lib/errors";
  import Problem from "./Problem.svelte";

  /** Ask before doing something, and stay open with the reason when it fails. */
  let {
    open = $bindable(false),
    title,
    action,
    onconfirm,
    children,
  }: {
    open?: boolean;
    title: string;
    /** What the button says. */
    action: string;
    onconfirm: () => Promise<unknown>;
    children?: Snippet;
  } = $props();

  let busy = $state(false);
  let error = $state<unknown>(null);

  $effect(() => {
    if (!open) error = null;
  });

  async function confirm(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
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
  <form class="grid gap-5" onsubmit={confirm}>
    {#if children}<div class="grid gap-3">{@render children()}</div>{/if}
    <!-- A failed check is shown step by step by whoever asked, so don't say it twice. -->
    {#if !(error instanceof ApiError && error.body.check)}<Problem {error} />{/if}
    <div class="flex flex-wrap justify-end gap-2">
      <Button onclick={() => (open = false)}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={busy}>{busy ? "Working…" : action}</Button>
    </div>
  </form>
</Dialog>
