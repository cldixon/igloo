<script lang="ts">
  import IglooMark from "./IglooMark.svelte";

  /** The mark and a name: "Igloo" on the main site, the instance's own name on an instance. */
  let { href = "/", name = "Igloo" }: { href?: string; name?: string } = $props();
</script>

<a {href} class="flex min-w-0 items-center gap-2.5 text-title font-semibold text-fg no-underline"
  ><IglooMark /><span class="truncate">{name}</span></a
>
