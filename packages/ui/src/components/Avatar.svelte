<script lang="ts">
  /** A person's avatar from their Bluesky profile, or the first letters of their name. */
  let {
    src,
    name,
    size = 20,
  }: { src?: string | null; name?: string | null; size?: number } = $props();

  let initials = $derived.by(() => {
    if (!name || name.startsWith("did:")) return "";
    const words = name
      .replace(/^@/, "")
      .split(/[\s._-]+/)
      .filter(Boolean);
    // A handle's first part says who; the rest is where. A name's words all count.
    const letters = /\s/.test(name) ? words.slice(0, 2).map((w) => [...w][0]) : [...words[0]!];
    return letters.slice(0, 2).join("").toUpperCase();
  });
</script>

{#if src}
  <img
    {src}
    alt=""
    width={size}
    height={size}
    loading="lazy"
    class="inline-block shrink-0 rounded-full bg-sunken object-cover align-middle"
    style:width="{size}px"
    style:height="{size}px"
  />
{:else}
  <span
    aria-hidden="true"
    class="inline-flex shrink-0 items-center justify-center rounded-full border border-line-soft bg-sunken align-middle font-sans leading-none font-semibold text-fg"
    style:width="{size}px"
    style:height="{size}px"
    style:font-size="{Math.round(size * 0.36)}px">{initials}</span
  >
{/if}
