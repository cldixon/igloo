/** Starts an instance from its environment variables: `bun src/server.ts`. */
import { openDatabase } from "@igloo/platform/sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { createInstance, VERSION, type Instance } from "./instance.ts";
import { Pages } from "./pages.ts";
import { readSettings, secretOf, SettingsError, type Env } from "./settings.ts";

const WEB = fileURLToPath(new URL("../web/build", import.meta.url));

export type RunningServer = {
  /** Where this process answers. */
  url: string;
  instance: Instance;
  /** Finish the requests under way, then close the database. */
  stop(): Promise<void>;
};

export async function startServer(env: Env, webDirectory = WEB): Promise<RunningServer> {
  const settings = readSettings(env);
  const secret = secretOf(settings);
  const db = openDatabase(join(settings.dataDir, "igloo.db"));
  let instance: Instance;
  let server: ReturnType<typeof Bun.serve>;
  try {
    instance = await createInstance(settings, secret, db);
    await instance.start();
    const app = createApp(instance, new Pages(webDirectory, db));
    server = Bun.serve({
      port: settings.port,
      fetch: (request, server) =>
        app.fetch(request, { address: server.requestIP(request)?.address }),
      // The longest Bun allows: joining the parts of a large upload takes a while.
      idleTimeout: 255,
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const address = settings.publicUrl ?? `http://localhost:${server.port}`;
  console.log(`Igloo ${VERSION} is running. Open ${address}`);
  if ((await instance.owner.passwordFrom()) === null) {
    const { madeCode } = instance.owner;
    console.log(
      `Nobody has set it up yet. On that page, choose a password with ${
        madeCode ? `this setup code: ${madeCode}` : "the setup code in IGLOO_SETUP_CODE."
      }`,
    );
  }

  let stopping: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${server.port}`,
    instance,
    stop: () =>
      (stopping ??= (async () => {
        await server.stop();
        await instance.stop();
        db.close();
      })()),
  };
}

/** Give up on requests that won't end, before the platform kills the process anyway. */
const GRACE_MS = 8_000;

/** Run until the platform says stop. */
export async function main(env: Env): Promise<void> {
  try {
    const running = await startServer(env);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        setTimeout(() => process.exit(0), GRACE_MS).unref();
        void running.stop().then(() => process.exit(0));
      });
    }
  } catch (error) {
    console.error(error instanceof SettingsError ? error.message : error);
    process.exit(1);
  }
}

if (import.meta.main) await main(process.env);
