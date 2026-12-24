<script lang="ts">
  /** How something works, in a few numbered steps side by side. */
  let { steps }: { steps: { title: string; text: string }[] } = $props();
</script>

<ol class="grid gap-x-10 gap-y-8 sm:grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]">
  {#each steps as step, i (step.title)}
    <li class="grid content-start gap-1 border-t-2 border-second pt-4">
      <span class="eyebrow" aria-hidden="true">{i + 1}</span>
      <h3 class="text-title font-semibold">{step.title}</h3>
      <p class="text-meta text-muted">{step.text}</p>
    </li>
  {/each}
</ol>
