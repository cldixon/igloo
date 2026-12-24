<script lang="ts">
  import { CopyButton } from "@igloo/ui";
  import type { Snippet } from "$lib/snippets";

  /** Code for other tools, one at a time. */
  let { snippets, title = "Use it" }: { snippets: Snippet[]; title?: string } = $props();

  const id = $props.id();
  let picked = $state<string>();
  let current = $derived(snippets.find((s) => s.id === picked) ?? snippets[0]);

  /** Arrow keys move between tabs, as people who use a keyboard expect. */
  function move(event: KeyboardEvent) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step || !current) return;
    event.preventDefault();
    const at = snippets.indexOf(current);
    picked = snippets[(at + step + snippets.length) % snippets.length]!.id;
    document.getElementById(`${id}-${picked}`)?.focus();
  }
</script>

{#if current}
  <section class="grid gap-3" aria-labelledby="{id}-title">
    <h2 id="{id}-title" class="text-title font-semibold">{title}</h2>
    <div role="tablist" aria-labelledby="{id}-title" class="flex flex-wrap gap-1.5">
      {#each snippets as s (s.id)}
        <button
          type="button"
          role="tab"
          id="{id}-{s.id}"
          aria-selected={s === current}
          aria-controls="{id}-panel"
          tabindex={s === current ? 0 : -1}
          onkeydown={move}
          onclick={() => (picked = s.id)}
          class="rounded-control px-3 py-1 text-[0.8125rem] leading-5 {s === current
            ? 'bg-fg text-bg'
            : 'bg-sunken text-fg hover:bg-line-soft'}">{s.tab}</button
        >
      {/each}
    </div>
    <div role="tabpanel" id="{id}-panel" aria-labelledby="{id}-{current.id}" class="grid gap-2">
      <pre class="code-block wrap-anywhere whitespace-pre-wrap">{current.code}</pre>
      <div class="flex items-start justify-between gap-4 text-meta">
        <p class="text-muted">{current.note ?? ""}</p>
        <CopyButton value={current.code} what={current.tab} />
      </div>
    </div>
  </section>
{/if}
