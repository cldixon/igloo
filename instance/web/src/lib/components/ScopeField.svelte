<script lang="ts">
  import type { Scope } from "@igloo/api";
  import { SCOPES } from "$lib/scopes";

  /** Choose what a token may do. */
  let {
    value = $bindable(),
    label,
    among = SCOPES.map((s) => s.id),
  }: { value: Scope; label: string; among?: Scope[] } = $props();
  const name = $props.id();
</script>

<fieldset class="grid gap-3">
  <legend class="mb-2 text-meta font-medium">{label}</legend>
  {#each SCOPES.filter((s) => among.includes(s.id)) as s (s.id)}
    <label class="check">
      <input type="radio" {name} value={s.id} bind:group={value} />
      <span class="grid"
        ><span>{s.label}</span><span class="text-meta text-muted">{s.text}</span></span
      >
    </label>
  {/each}
</fieldset>
