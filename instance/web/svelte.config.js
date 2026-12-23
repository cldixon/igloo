import adapter from "@sveltejs/adapter-static";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    // Client-rendered (ssr = false). The server sends index.html for every
    // path that isn't a file (src/static.ts), so deep links work.
    adapter: adapter({
      pages: "build",
      assets: "build",
      fallback: "index.html",
      precompress: false,
      strict: false,
    }),
    alias: {
      "@igloo/shared": "../src/shared/index.ts",
    },
  },
};

export default config;
