<script lang="ts">
  import { Field, Notice } from "@igloo/ui";
  import { readPaste, type Found } from "$lib/paste";
  import { describeFound, type PasteAnswer } from "$lib/providers";

  /**
   * One box for whatever the provider gave. It is read here, in the browser,
   * and what it says goes to the form; the text itself isn't kept or shown.
   */
  let { onfound, said = $bindable(null) }: { onfound: (found: Found) => void; said?: PasteAnswer } =
    $props();

  let text = $state("");

  function take(pasted: string): boolean {
    const found = readPaste(pasted);
    const what = describeFound(found);
    if (!what) {
      said = pasted.trim() ? "nothing" : null;
      return false;
    }
    text = "";
    said = { found: what, temporary: found.temporary };
    onfound(found);
    return true;
  }

  /** Dropped in, or filled by a password manager. Someone typing isn't done until they leave. */
  function allAtOnce(e: Event): boolean {
    if (!("inputType" in e) || !e.inputType) return true;
    if (e.inputType === "insertText") return (e as InputEvent).data?.length !== 1;
    return e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop";
  }
</script>

<div class="grid gap-3">
  <Field
    label="Paste what you copied"
    hint="Any of it, in any order: lines from a .env file, a page of keys, or the bucket's address."
  >
    <textarea
      class="input code"
      name="paste"
      rows="3"
      bind:value={text}
      placeholder="ACCESS_KEY_ID=…"
      autocomplete="off"
      autocapitalize="none"
      spellcheck="false"
      onpaste={(e) => {
        if (take(e.clipboardData?.getData("text/plain") ?? "")) e.preventDefault();
      }}
      oninput={(e) => {
        if (allAtOnce(e)) take(e.currentTarget.value);
      }}
      onchange={(e) => take(e.currentTarget.value)}></textarea>
  </Field>
  <div role="status">
    {#if said === "nothing"}
      <p class="text-meta">
        We couldn't find a key or an address in that. You can fill in the fields by hand.
      </p>
    {:else if said}
      <Notice tone="success">
        <p>Found {said.found}. Check the fields below.</p>
        {#if said.temporary}
          <p>
            This key is a temporary one, which stops working within hours. Make one for a user
            instead.
          </p>
        {/if}
      </Notice>
    {/if}
  </div>
</div>
