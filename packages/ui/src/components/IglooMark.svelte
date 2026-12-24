<script lang="ts">
  /** The mark: an igloo with its door lit in the theme's color. Decorative; name it in words beside it. */
  let { size = 30 }: { size?: number } = $props();
</script>

<svg
  viewBox="0 0 30 20"
  width={size}
  height={(size * 2) / 3}
  aria-hidden="true"
  class="shrink-0"
  fill="none"
>
  <path d="M2 18a13 13 0 0 1 26 0z" class="stroke-fg" stroke-width="2" stroke-linejoin="round" />
  <path d="M11 18v-4a4 4 0 0 1 8 0v4z" class="fill-live" />
</svg>
