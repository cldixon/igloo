// The Igloo website: the landing page at / (src/pages/index.astro) and the docs
// at /docs/ (Starlight). Starlight serves only the /docs/ tree: its pages live
// in src/content/docs/docs/, so each one's slug starts with docs/.
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import { REPO, UNRELEASED } from "./src/consts.ts";

// Code is on the navy ground in both modes, as everywhere else in Igloo.
// Expressive Code needs literal colors at build time; they are tokens.css's.
const code = {
  name: "igloo",
  type: "dark",
  colors: { "editor.background": "#062a66", "editor.foreground": "#f4f8fb" },
  tokenColors: [
    { settings: { foreground: "#f4f8fb" } },
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#9fb3c8" } },
    { scope: ["string", "punctuation.definition.string"], settings: { foreground: "#34d6a6" } },
    {
      scope: ["keyword", "storage", "entity.name.tag", "support.type.property-name"],
      settings: { foreground: "#7fc4f2" },
    },
    { scope: ["keyword.operator"], settings: { foreground: "#f4f8fb" } },
  ],
};

export default defineConfig({
  site: "https://igloo.cldixon.dev",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "Igloo docs",
      description: "How to run Igloo on top of your object storage, and how to use it.",
      head: UNRELEASED ? [{ tag: "meta", attrs: { name: "robots", content: "noindex" } }] : [],
      social: [{ icon: "github", label: "GitHub", href: REPO }],
      editLink: { baseUrl: `${REPO}/edit/main/site/` },
      plugins: [starlightLinksValidator({ exclude: ["/"] })],
      expressiveCode: {
        themes: [code],
        defaultProps: { frame: "code" },
        styleOverrides: {
          borderRadius: "12px",
          borderWidth: "0px",
          codeFontFamily: "var(--font-code)",
          codeFontSize: "0.875rem",
          codeLineHeight: "1.6",
          frames: { frameBoxShadowCssValue: "none" },
        },
      },
      customCss: [
        "@fontsource-variable/geist/wght.css",
        "@fontsource-variable/geist-mono/wght.css",
        "../packages/ui/src/tokens.css",
        "./src/styles/docs.css",
      ],
      components: { SiteTitle: "./src/components/SiteTitle.astro" },
      sidebar: [
        {
          label: "Start here",
          items: ["docs", "docs/get-started", "docs/connect-a-bucket", "docs/how-it-works"],
        },
        {
          label: "Use your data",
          items: [
            "docs/addresses",
            "docs/sharing",
            "docs/command-line",
            "docs/mcp",
            "docs/python",
            "docs/api",
          ],
        },
        {
          label: "Run it",
          items: [
            "docs/railway",
            "docs/docker",
            "docs/settings",
            "docs/updates-and-backups",
            "docs/security",
          ],
        },
      ],
    }),
  ],
});
