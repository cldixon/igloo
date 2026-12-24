import { defineWranglerConfig } from "wrangler/experimental-config";

// cf builds this Worker with the Wrangler bundler. Settings that cf's own
// config does not cover yet live here.
export default defineWranglerConfig({
  assetsDirectory: "./web/build",
  // Keeps requests' loopback address under `cf dev`, so that sign-in can use an
  // AT Protocol loopback client.
  dev: { port: 8787, host: "127.0.0.1:8787" },
});
