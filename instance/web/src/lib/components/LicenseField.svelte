<script lang="ts">
  import { Field } from "@igloo/ui";
  import { LICENSES } from "$lib/text";

  /** A licence by its SPDX id, with the usual ones suggested; anything else can be typed. */
  let { value = $bindable(""), required = false }: { value?: string; required?: boolean } =
    $props();
  const id = $props.id();

  let known = $derived(LICENSES.find((l) => l.id.toLowerCase() === value.trim().toLowerCase()));
  let hint = $derived(
    known
      ? `${known.id}: ${known.meaning}.`
      : value.trim()
        ? "Not one of the usual ones, which is fine. An SPDX id helps tools recognise it."
        : required
          ? "Needed on this site. For open data, CC0-1.0 or CC-BY-4.0 are common."
          : "What others may do with the data. For open data, CC0-1.0 or CC-BY-4.0 are common.",
  );
</script>

<Field label={required ? "Licence" : "Licence (optional)"} {hint}>
  <input
    class="input"
    name="license"
    list="{id}-licenses"
    bind:value
    maxlength="100"
    autocomplete="off"
    spellcheck="false"
    placeholder="CC-BY-4.0"
    {required}
  />
  <datalist id="{id}-licenses">
    {#each LICENSES as l (l.id)}<option value={l.id}>{l.meaning}</option>{/each}
  </datalist>
</Field>
