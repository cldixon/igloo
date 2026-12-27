<script lang="ts">
  import type { Provider } from "@igloo/api";
  import { Field, PasswordInput } from "@igloo/ui";
  import { readPaste } from "$lib/paste";
  import { provider } from "$lib/providers";

  /** The two halves of a new key for a bucket that is connected already. */
  let {
    of,
    accessKeyId = $bindable(""),
    secretAccessKey = $bindable(""),
  }: { of: Provider; accessKeyId?: string; secretAccessKey?: string } = $props();
  let p = $derived(provider(of));

  /** Both halves may be pasted into the first field at once. */
  function paste(event: ClipboardEvent) {
    const found = readPaste(event.clipboardData?.getData("text/plain") ?? "");
    if (!found.accessKeyId || !found.secretAccessKey) return;
    event.preventDefault();
    accessKeyId = found.accessKeyId;
    secretAccessKey = found.secretAccessKey;
  }
</script>

<Field label={p.keyLabel ?? "Access key ID"} hint="You can paste both halves of the key here.">
  <input
    class="input data"
    name="accessKeyId"
    bind:value={accessKeyId}
    onpaste={paste}
    autocomplete="off"
    autocapitalize="none"
    spellcheck="false"
  />
</Field>
<Field label={p.secretLabel ?? "Secret access key"}>
  <PasswordInput name="secretAccessKey" bind:value={secretAccessKey} autocomplete="new-password" />
</Field>
