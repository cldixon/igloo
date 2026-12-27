<script lang="ts">
  import type { Snippet } from "svelte";
  import Check from "@lucide/svelte/icons/check";

  /** One numbered step of connecting a bucket. When `done`, only its summary is left. */
  let { n, title, done, children }: { n: number; title: string; done?: string; children: Snippet } =
    $props();
</script>

<section class="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 sm:gap-x-5" aria-labelledby="step-{n}">
  <span
    aria-hidden="true"
    class="grid size-8 place-items-center rounded-full font-mono text-meta {done
      ? 'bg-primary text-primary-fg'
      : 'bg-sunken text-fg'}"
    >{#if done}<Check size={16} strokeWidth={2.5} />{:else}{n}{/if}</span
  >
  <div class="grid content-start gap-5 pb-10">
    <h2 id="step-{n}" tabindex="-1" class="text-title leading-8 font-semibold outline-none">
      {title}{#if done}<span class="block text-meta font-normal tracking-normal text-muted"
          >{done}</span
        >{/if}
    </h2>
    {#if !done}{@render children()}{/if}
  </div>
</section>
