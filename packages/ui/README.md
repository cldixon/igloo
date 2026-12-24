# @igloo/ui

igloo's design system: one set of tokens, base styles and Svelte components for every igloo surface. The instance (`instance/web`), the AppView (`appview/web`) and a future docs site all build from it, so a data dir looks the same wherever it is shown, and every deploy gets the design automatically.

Stack: Svelte 5, Tailwind v4, [Bits UI](https://bits-ui.com) for interactive primitives (dropdown menu, dialog), [Lucide](https://lucide.dev) icons.

## Using it

```css
/* src/app.css */
@import "tailwindcss";
@import "@igloo/ui/igloo.css";
```

```svelte
<script lang="ts">
  import { Shell, DataDirView, FileTable } from "@igloo/ui";
</script>
```

Add `@tailwindcss/vite` to the app's Vite plugins. `igloo.css` also tells Tailwind to scan the components, so their classes are generated.

Plain TypeScript (no Svelte) can import `@igloo/ui/format` and `@igloo/ui/types`, which is how Worker code shares formatting and model types with the pages.

## Two themes

`data-theme` on `<html>` picks the brand, so you always know which side you are on:

- `borealis` (navy and mint): Igloo itself, the main site.
- `night` (violet): someone's own instance, both its public pages and its console.

Inside either, the class `ground` puts an area on the theme's dark color and remaps every role below it, so the same components work on both. Headers, banners and the whole console are `ground`; what people read is on white. The console shows Borealis in one place, the banner after publishing, because that is the moment data reaches the network. There is no automatic dark mode: dark areas are part of the design.

The design comes from the Paper file "Igloo". Type is Geist and Geist Mono, bundled, so no page loads a font from elsewhere.

## Tokens (`src/igloo.css`)

A theme sets the palette; roles read it, and components use only roles. Tailwind utilities read them: `bg-bg`, `bg-sunken`, `text-fg`, `text-muted`, `text-link`, `border-line`, `border-line-soft`, `bg-primary text-primary-fg`, `text-live`, `font-mono`, `rounded-control`, `max-w-reading`.

| Group  | Tokens                                                                                                                                         |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Color  | `--bg --surface --sunken --fg --muted --link --line --line-soft --edge --primary --primary-fg --focus --live --dark --danger`                  |
| Type   | `--font-body --font-display --font-code`, and the scale `text-label text-data text-meta text-body text-section text-title text-page text-hero` |
| Shape  | `--radius-control --radius-input --radius-panel`                                                                                               |
| Widths | `--width-page --width-reading --width-form`                                                                                                    |

Layout classes: `.columns` (the page grid; `Shell` sets it) and `.band` (a full-width strip in it; use `Band`), `.aurora`, `.card`, `.tile`, `.code-block`, `.link`.

Shared classes: `.eyebrow` (small uppercase mono label), `.data` (anything from a file system: paths, sizes, hashes, times), `.input`, `.check`, `table.table` with `.num` and `.nowrap` cells inside `.table-scroll`, and `.prose` for READMEs.

## Components

| Component                                 | What it is                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Shell`                                   | The page frame: top bar (brand, nav, account), main, footer                                           |
| `Brand`, `NavLink`, `AccountMenu`         | Top bar parts. The account menu is the signed-in handle with a dropdown                               |
| `PageHeader`, `Section`, `Breadcrumbs`    | Page and section headings, with meta lines and an actions column                                      |
| `Band`, `IglooMark`                       | A full-width strip, with the aurora if asked; the mark                                                |
| `SideNav`                                 | The console's pages in named groups; one scrolling row on a phone                                     |
| `Steps`, `Facts`, `Stat`                  | How something works in numbered steps; label and value pairs in a sidebar; one number                 |
| `TabNav`                                  | Page tabs as links (shareable, server-rendered); disabled tabs reserve later features                 |
| `Stepper`                                 | Steps of a flow: 1 files › 2 details › 3 review                                                       |
| `DataDirView`                             | A published data dir: header, byline, actions, and files, README, schema, query, mirrors, record tabs |
| `FileTable`                               | Files with size, rows, format and sha256; sortable; paths wrap, numbers never do                      |
| `DataDirTable`                            | A listing of data dirs, filterable and sortable                                                       |
| `DatasetRow`                              | One dataset in the feed, in search results or on an owner's page                                      |
| `ColumnTable`                             | A dataset's columns with their DuckDB types                                                           |
| `LoadSnippet`                             | Copyable code that loads a dataset, for Python and the command line                                   |
| `DropZone`                                | Drop or choose files and folders                                                                      |
| `Checklist`, `Progress`, `Badge`          | What was checked and how it went; how far along; one word about a thing                               |
| `ClassicIndex`                            | The plain `Index of /` listing, the AutoIndex nod                                                     |
| `ActivityRow`                             | One feed event: status, avatar, actor, verb, data dir, instance, age                                  |
| `StatusMark`                              | The status slot: live (published, online) or dark (draft, unreachable). The lit igloo goes here       |
| `PersonLink`, `Avatar`                    | A person's handle and avatar                                                                          |
| `MetaList`                                | Key/value facts as a table                                                                            |
| `SignInForm`                              | AT Protocol sign-in: a handle and "Continue with AT Protocol"                                         |
| `Button`, `Field`, `CopyButton`, `Dialog` | Controls                                                                                              |
| `Notice`, `EmptyState`, `Loading`         | Messages and states                                                                                   |
| `Markdown`                                | Markdown from a record                                                                                |
| `Readme`, `QueryPanel`                    | A README fetched and checked against its sha256; in-browser SQL with DuckDB-WASM                      |
| `ServerSignature`                         | `igloo/0.1 Server at <host> Port 443`                                                                 |

## Rules

- Records and READMEs come from other people. Render record fields as text. READMEs go through `renderMarkdown`, which escapes raw HTML, drops unsafe links and turns images into links, so no page loads anything from a server a stranger chose. Avatars are the one exception; the caller must pass only addresses it built itself (the main site uses Bluesky's CDN for the owner's own blob).
- Monospace and tabular numbers for anything from a file system.
- Features from later phases (mirrors, follows, likes, liveness) keep their place in the layout, shown disabled or marked "later", so adding them doesn't move anything.
