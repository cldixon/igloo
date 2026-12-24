<script lang="ts">
  /** Steps of a flow: 1 files › 2 details › 3 review. Done steps are links back. */
  type Step = { label: string; href?: string | null; state: "done" | "current" | "todo" };
  let { steps, label = "Progress" }: { steps: Step[]; label?: string } = $props();
</script>

<nav aria-label={label}>
  <ol class="grid grid-flow-col auto-cols-fr gap-3">
    {#each steps as step, i (i)}
      <li
        class="border-t-3 pt-2 font-mono text-label {step.state === 'done'
          ? 'border-live'
          : step.state === 'current'
            ? 'border-second'
            : 'border-line-soft'}"
      >
        {#if step.state === "current"}
          <span aria-current="step" class="font-medium">{i + 1} · {step.label}</span>
        {:else if step.href}
          <a href={step.href} class="text-muted hover:text-fg">{i + 1} · {step.label}</a>
        {:else}
          <span class="text-muted">{i + 1} · {step.label}</span>
        {/if}
      </li>
    {/each}
  </ol>
</nav>
