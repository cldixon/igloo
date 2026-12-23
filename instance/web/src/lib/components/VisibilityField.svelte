<script lang="ts">
  import { instance } from "$lib/instance.svelte";

  /** Public or private, and what each means here. */
  let { value = $bindable(false), disabled = false }: { value?: boolean; disabled?: boolean } =
    $props();
  let blocked = $derived(instance.warning("public-bucket") ?? instance.warning("no-spaces"));
</script>

<fieldset class="grid gap-3" {disabled}>
  <legend class="mb-1 text-meta">Who can read it</legend>
  <label class="check">
    <input
      type="radio"
      name="visibility"
      value="public"
      checked={!value}
      onchange={() => (value = false)}
    />
    <span
      ><span class="font-semibold">Public</span>
      <span class="block text-meta text-muted"
        >Anyone can find it, read about it and download it.</span
      ></span
    >
  </label>
  <label class="check">
    <input
      type="radio"
      name="visibility"
      value="private"
      checked={value}
      disabled={!!blocked && !value}
      onchange={() => (value = true)}
    />
    <span
      ><span class="font-semibold">Private</span>
      <span class="block text-meta text-muted"
        >Only you and the people you add by handle. Your account's server (your PDS) keeps the list
        and is asked every time someone reads. The files are access-controlled, not encrypted by
        igloo: whoever runs the bucket can read them.</span
      >
      {#if blocked}<span class="block text-meta font-semibold">{blocked.message}</span>{/if}</span
    >
  </label>
  <p class="text-meta text-muted">
    This is fixed when you first publish. Until then you can change your mind.
  </p>
</fieldset>
