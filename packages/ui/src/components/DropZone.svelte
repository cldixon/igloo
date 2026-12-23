<script lang="ts">
  import { droppedFiles, pickedFiles, type PickedFile } from "../files.js";

  /** Drop files or a folder, or browse for them. */
  let {
    onfiles,
    hint,
    disabled = false,
  }: { onfiles: (files: PickedFile[]) => void; hint?: string; disabled?: boolean } = $props();

  let over = $state(false);
  let fileInput: HTMLInputElement;
  let folderInput: HTMLInputElement;

  async function drop(event: DragEvent) {
    event.preventDefault();
    over = false;
    if (disabled || !event.dataTransfer) return;
    onfiles(await droppedFiles(event.dataTransfer));
  }

  function pick(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files) onfiles(pickedFiles(input.files));
    // So that picking the same file again counts.
    input.value = "";
  }
</script>

<div
  role="group"
  aria-label="Add files"
  class="grid justify-items-center gap-1 border border-dashed border-line px-4 py-6 text-center {over
    ? 'bg-sunken'
    : ''} {disabled ? 'opacity-50' : ''}"
  ondragover={(e) => {
    e.preventDefault();
    over = !disabled;
  }}
  ondragleave={() => (over = false)}
  ondrop={drop}
>
  <p>
    Drop files or a folder here, or
    <button
      type="button"
      class="underline underline-offset-2"
      {disabled}
      onclick={() => fileInput.click()}>choose files</button
    >
    or
    <button
      type="button"
      class="underline underline-offset-2"
      {disabled}
      onclick={() => folderInput.click()}>a folder</button
    >
  </p>
  {#if hint}<p class="text-meta text-muted">{hint}</p>{/if}
  <input
    bind:this={fileInput}
    type="file"
    multiple
    hidden
    onchange={pick}
    data-testid="files"
    aria-label="Files"
  />
  <input
    bind:this={folderInput}
    type="file"
    webkitdirectory
    hidden
    onchange={pick}
    aria-label="Folder"
  />
</div>
