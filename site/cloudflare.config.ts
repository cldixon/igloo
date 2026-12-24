import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "igloo-site",
    compatibilityDate: "2026-10-01",
    // No Worker code: the site is static, Astro's build in dist/ (see
    // wrangler.config.ts), served as Workers static assets.
    assets: {
      htmlHandling: "force-trailing-slash",
      notFoundHandling: "404-page",
    },
    // igloo.cldixon.dev still belongs to the old Worker, igloo-appview. Moving
    // it here is `domains: ["igloo.cldixon.dev"]`, once the release is out.
    workersDev: true,
    previewUrls: true,
  },
});
