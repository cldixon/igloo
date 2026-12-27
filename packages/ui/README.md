# @igloo/ui

Igloo's design system: one set of tokens, base styles and Svelte 5 components. `instance/web` builds its pages from it. The docs site uses only the tokens.

```css
@import "tailwindcss";
@import "@igloo/ui/igloo.css";
```

```svelte
<script lang="ts">
  import { PageHeader, Shell } from "@igloo/ui";
</script>
```

Add `@tailwindcss/vite` to the app's Vite plugins. `igloo.css` also tells Tailwind to scan the components.

## One palette

Navy and mint, from the Paper file "Igloo". Type is Geist and Geist Mono, bundled, so no page loads a font from elsewhere.

The class `ground` puts an area on the dark navy and gives every role below it its dark value, so the same components work on both. Top bars, bands, signing in and the console are `ground`; what visitors read is on white. There is no automatic dark mode.

## Tokens

`src/tokens.css` has them as plain CSS variables: a palette, then roles that read it. Components use only roles, through Tailwind utilities such as `bg-bg`, `bg-sunken`, `text-muted`, `text-link`, `border-line-soft`, `bg-primary text-primary-fg`, `rounded-control` and `max-w-reading`. `src/igloo.css` adds the type scale (`text-label` to `text-hero`) and these classes:

- Layout: `.columns` (the page grid, which `Shell` sets), `.band` (use `Band`), `.aurora`.
- Boxes: `.card` (outlined), `.tile` (filled), `.code-block`.
- Text: `.eyebrow` (small uppercase label), `.data` (anything from a file system), `.link` (a button that reads as a link), `.prose` (a README).
- Forms and tables: `.input`, `.check`, `table.table` with `.num` and `.nowrap` cells inside `.table-scroll`.

## Components

| Component                                                                  | What it is                                                      |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `Shell`, `Brand`, `SideNav`, `ServerSignature`                             | The frame: top bar, the console's side links, footer            |
| `Band`, `PageHeader`, `Breadcrumbs`, `Section`, `TabNav`                   | The parts of a page. Tabs are links, so each one has an address |
| `Button`, `Field`, `PasswordInput`, `CopyButton`, `Dialog`, `DropZone`     | Controls                                                        |
| `Notice`, `EmptyState`, `Loading`, `Checklist`, `Progress`                 | States, and how something went                                  |
| `Badge`, `Stat`, `Facts`, `CodeBlock`, `Markdown`                          | Showing things                                                  |
| `formatBytes`, `formatDate`, `timeAgo`, `plural` (also `@igloo/ui/format`) | Formatting                                                      |

## Rules

- File names, READMEs and data are untrusted. Render them as text. A README goes through `Markdown`, which escapes raw HTML, drops unsafe links and turns images into links, so no page loads anything from a server a stranger chose. `{@html}` is used nowhere else.
- Monospace and tabular numbers for anything from a file system.
- Pages compose components. A new visual direction changes the tokens, not the pages.
