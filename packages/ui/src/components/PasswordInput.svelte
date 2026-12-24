<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements";

  /** Something secret to type or paste, hidden until asked for. */
  let {
    value = $bindable(""),
    ...rest
  }: Omit<HTMLInputAttributes, "type" | "value" | "class"> & { value?: string } = $props();
  let shown = $state(false);
</script>

<span class="relative block">
  <input
    {...rest}
    class="input pr-16"
    type={shown ? "text" : "password"}
    bind:value
    autocapitalize="none"
    spellcheck="false"
  />
  <button
    type="button"
    class="absolute inset-y-0 right-3 text-meta link"
    aria-pressed={shown}
    aria-label="Show what is typed"
    onclick={() => (shown = !shown)}>{shown ? "hide" : "show"}</button
  >
</span>
