import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { defineConfig, searchForWorkspaceRoot } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

/** Where the instance server runs (scripts/dev.ts starts both). */
const SERVER = process.env.IGLOO_DEV_SERVER ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [tailwindcss(), sveltekit()],
  server: {
    host: "127.0.0.1",
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), resolve(here, "..")] },
    proxy: {
      "/api": SERVER,
      "/mcp": SERVER,
      // A file of a dataset or a share link: any address whose last part has a dot in it.
      "^/(?!@|src/|node_modules/|\\.svelte-kit/|admin)[^?]+/[^/?]*\\.[^/?]+(\\?.*)?$": SERVER,
    },
  },
});
