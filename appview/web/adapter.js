import { writeFileSync } from "node:fs";

/**
 * Writes the pages where the site's Bun server loads them from
 * (../src/pages.ts): static files in client/, the renderer in server/, and an
 * entry that exports both SvelteKit's Server and its manifest.
 *
 * @param {{ out: string }} options
 * @returns {import('@sveltejs/kit').Adapter}
 */
export default function inProcess({ out }) {
  return {
    name: "igloo-in-process",
    async adapt(builder) {
      builder.rimraf(out);
      builder.mkdirp(out);
      builder.writeClient(`${out}/client`);
      builder.writePrerendered(`${out}/client`);
      builder.writeServer(`${out}/server`);
      writeFileSync(
        `${out}/entry.js`,
        `export { Server } from "./server/index.js";\n` +
          `export const manifest = ${builder.generateManifest({ relativePath: "./server" })};\n`,
      );
    },
  };
}
