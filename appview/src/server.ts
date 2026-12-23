/** The main site's process: `bun src/server.ts`, or `bun dist/server.js` once built. */
import { openDatabase } from "@igloo/platform/sqlite";
import { loadPages } from "./pages.ts";
import { SettingsError, databasePath, readSettings, type Settings } from "./settings.ts";
import { MAX_BODY_BYTES, Site } from "./site.ts";

function settingsOrExit(): Settings {
  try {
    return readSettings(process.env);
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    console.error(`Settings: ${error.message}`);
    process.exit(1);
  }
}

const settings = settingsOrExit();
const db = openDatabase(databasePath(settings));
const site = await Site.open(settings, db, { pages: await loadPages() });

const server = Bun.serve({
  port: settings.port,
  hostname: "0.0.0.0",
  maxRequestBodySize: MAX_BODY_BYTES,
  fetch: (request, server) => site.fetch(request, server.requestIP(request)?.address),
  error(error) {
    console.error("Unhandled", error);
    return new Response("Something went wrong here", { status: 500 });
  },
});
console.log(`Igloo main site at ${settings.publicUrl} (port ${server.port})`);
if (settings.adminDids.size === 0) {
  console.warn(
    "IGLOO_ADMIN_DIDS is empty: nobody can approve publishers, so nothing will be listed",
  );
}
await site.start();

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: finishing up`);
  // Requests and jobs under way get a moment; jobs left over run after the restart.
  const deadline = setTimeout(() => process.exit(0), 15_000);
  await Promise.all([server.stop(), site.stop()]);
  clearTimeout(deadline);
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
