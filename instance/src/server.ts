/** Starts an instance from its environment variables: `bun src/server.ts`. */
import { openDatabase } from "@igloo/platform/sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { getOwner } from "./auth/accounts.ts";
import { resumeProcessing, sweepUploads } from "./data/drafts.ts";
import { createInstance, SOFTWARE, type Instance, type Overrides } from "./instance.ts";
import { claudeModel } from "./data/draft.ts";
import { s3Bucket, s3FromEnv } from "./s3.ts";
import { readSettings, SettingsError, type Env } from "./settings.ts";
import { staticFiles } from "./static.ts";

const WEB = fileURLToPath(new URL("../web/build", import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

export type RunningServer = {
  url: string;
  instance: Instance;
  /** Finish the requests and background work under way, then close the database. */
  stop(): Promise<void>;
};

export async function startServer(env: Env, overrides?: Overrides): Promise<RunningServer> {
  const settings = await readSettings(env, s3Bucket);
  const aiKey = env.IGLOO_AI_KEY?.trim();
  const db = openDatabase(join(settings.dataDir, "igloo.sqlite"));
  let instance: Instance;
  let server: ReturnType<typeof Bun.serve>;
  try {
    instance = await createInstance(
      settings,
      db,
      { opener: s3FromEnv(env), askModel: aiKey ? claudeModel(aiKey) : undefined },
      overrides,
    );
    const app = createApp(instance, staticFiles(WEB, settings));
    server = Bun.serve({
      port: settings.port,
      fetch: (request, server) =>
        app.fetch(request, { address: server.requestIP(request)?.address }),
      // The longest Bun allows: publishing checks every file before it answers.
      idleTimeout: 255,
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const { background, setupCode } = instance;
  if (settings.mode === "single" && !(await getOwner(db))) {
    console.log(
      setupCode.generated
        ? `This instance has no owner yet. Open ${settings.publicUrl}/admin and enter this setup code: ${setupCode.generated}`
        : `This instance has no owner yet. Open ${settings.publicUrl}/admin and enter IGLOO_SETUP_CODE.`,
    );
  }
  void background.run("Resuming uploads", () => resumeProcessing(instance));
  const sweep = () => void background.run("Sweeping uploads", () => sweepUploads(instance));
  const sweeper = setInterval(sweep, DAY_MS);
  sweep();
  console.log(`igloo ${SOFTWARE} listening on port ${server.port}`);

  let stopping: Promise<void> | undefined;
  return {
    url: settings.publicUrl,
    instance,
    stop: () =>
      (stopping ??= (async () => {
        clearInterval(sweeper);
        await server.stop();
        await instance.jobs.stop();
        await background.idle();
        await instance.gateLog.flush();
        db.close();
      })()),
  };
}

/** Give up on requests that won't end, before the platform kills the process anyway. */
const GRACE_MS = 10_000;

if (import.meta.main) {
  try {
    const running = await startServer(process.env);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        console.log("Stopping");
        setTimeout(() => process.exit(0), GRACE_MS).unref();
        void running.stop().then(() => process.exit(0));
      });
    }
  } catch (error) {
    console.error(error instanceof SettingsError ? error.message : error);
    process.exit(1);
  }
}
