<script lang="ts">
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";

  /** Copy a value with one click. `what` tells screen readers what it copies. */
  let { value, label = "copy", what }: { value: string; label?: string; what?: string } = $props();
  let copied = $state(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      // Clipboard refused (insecure origin, permissions); the value stays visible.
    }
  }
</script>

<button type="button" onclick={copy} class="inline-flex items-center gap-1.5 link">
  {#if copied}<Check size={12} aria-hidden="true" /><span role="status">copied</span>{:else}<Copy
      size={12}
      aria-hidden="true"
    /><span
      >{label}{#if what}<span class="sr-only">: {what}</span>{/if}</span
    >{/if}
</button>
