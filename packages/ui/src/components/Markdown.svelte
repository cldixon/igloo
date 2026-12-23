<script lang="ts">
  import { renderMarkdown } from "../markdown.js";

  /** Markdown from a record. Raw HTML shows as text and images as links. */
  let { text }: { text: string } = $props();
  let html = $derived(renderMarkdown(text));
</script>

<!-- Rendered by renderMarkdown, which escapes raw HTML and unsafe links. -->
<div class="prose">{@html html}</div>
