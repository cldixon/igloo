<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  /**
   * One button for every surface. "primary" is the one filled action on a
   * screen; "quiet" is a text-weight action inside rows and toolbars. With an
   * href it renders a link that looks like a button.
   */
  type Props = HTMLButtonAttributes & {
    variant?: "primary" | "default" | "quiet";
    size?: "sm" | "md";
    href?: string;
    children: Snippet;
  };
  let {
    variant = "default",
    size = "md",
    href,
    children,
    class: extra = "",
    ...rest
  }: Props = $props();

  const base =
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-medium no-underline transition-colors disabled:cursor-not-allowed disabled:opacity-50";
  let classes = $derived(
    [
      base,
      size === "sm"
        ? "px-3.5 py-1 text-[0.8125rem] leading-5"
        : "px-5 py-2 text-[0.9375rem] leading-6",
      variant === "primary"
        ? "border border-primary bg-primary text-primary-fg not-disabled:hover:bg-[color-mix(in_srgb,var(--primary)_88%,var(--fg))]"
        : variant === "quiet"
          ? "border border-transparent link"
          : "border border-edge/60 bg-surface text-fg not-disabled:hover:bg-sunken",
      extra,
    ].join(" "),
  );
</script>

{#if href}
  <a {href} class={classes}>{@render children()}</a>
{:else}
  <button type="button" {...rest} class={classes}>{@render children()}</button>
{/if}
