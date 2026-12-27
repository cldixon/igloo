<script lang="ts">
  import { renderMarkdown } from "../markdown.js";

  /**
   * Markdown from a bucket or the owner. Raw HTML shows as text and images as
   * links. `resolve` turns a relative link into an address; without it those
   * keep only their text.
   */
  let { text, resolve }: { text: string; resolve?: (path: string) => string } = $props();
  let html = $derived(renderMarkdown(text, resolve));
</script>

<!-- Rendered by renderMarkdown, which escapes raw HTML and unsafe links. Links can lead to files,
     which the app's own router knows nothing about. -->
<div class="prose" data-sveltekit-reload>{@html html}</div>
