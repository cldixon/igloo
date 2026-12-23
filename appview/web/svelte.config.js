import inProcess from "./adapter.js";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    // Pages are server-rendered inside the site's own process, so shared links
    // get real titles and previews.
    adapter: inProcess({ out: "../dist/pages" }),
    // Types only: the server hands pages its live objects as event.platform.
    alias: { $server: "../src" },
    csp: {
      mode: "nonce",
      directives: {
        "default-src": ["self"],
        // The query panel loads DuckDB-WASM, pinned, from jsDelivr.
        "script-src": ["self", "wasm-unsafe-eval", "blob:", "https://cdn.jsdelivr.net"],
        "worker-src": ["self", "blob:"],
        "style-src": ["self", "unsafe-inline"],
        // Avatars, from the owner's own blob on Bluesky's CDN. Nothing else.
        "img-src": ["self", "data:", "https://cdn.bsky.app"],
        // Files are read straight from their owners' locations.
        "connect-src": ["self", "https:"],
        // Signing in redirects the form to the account's own server.
        "form-action": ["self", "https:"],
        "frame-ancestors": ["none"],
        "object-src": ["none"],
        "base-uri": ["self"],
      },
    },
  },
};

export default config;
