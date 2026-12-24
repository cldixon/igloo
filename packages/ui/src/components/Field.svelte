<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * A labelled form control, with an optional hint under it and an error. The
   * label alone names the control; the hint and error describe it.
   */
  let {
    label,
    hint,
    error,
    children,
  }: {
    label: string;
    hint?: string | Snippet;
    error?: string | null;
    children: Snippet;
  } = $props();

  const id = $props.id();
  let described = $derived(
    [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" "),
  );

  /** The control is the caller's, so it is told here what describes it. */
  function describe(field: HTMLLabelElement) {
    const control = field.querySelector("input, select, textarea");
    if (described) control?.setAttribute("aria-describedby", described);
    else control?.removeAttribute("aria-describedby");
  }
</script>

<div class="grid content-start gap-1.5">
  <label class="grid gap-1.5" {@attach describe}>
    <span class="text-meta font-medium">{label}</span>
    {@render children()}
  </label>
  {#if typeof hint === "string"}
    <span id="{id}-hint" class="text-meta text-muted">{hint}</span>
  {:else if hint}
    <span id="{id}-hint" class="text-meta text-muted">{@render hint()}</span>
  {/if}
  {#if error}<span id="{id}-error" class="text-meta font-medium text-danger" role="alert"
      >{error}</span
    >{/if}
</div>
