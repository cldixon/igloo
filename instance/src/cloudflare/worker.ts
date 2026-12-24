/**
 * An instance on Cloudflare. The Worker sends pages and file bytes itself, from
 * its assets and its R2 bucket, and passes everything else to one Durable
 * Object, which is the same server as in a container: one process, one SQLite
 * file (server.ts).
 */
import "@igloo/platform/workers-request";
import { durableDatabase } from "@igloo/platform/durable";
import { LINKS_PATH, linkSigner, r2Opener, serveLink } from "@igloo/storage/r2";
import { DurableObject } from "cloudflare:workers";
import { generateToken } from "@igloo/platform";
import type { Hono } from "hono";
import { createApp, type Incoming } from "../app.ts";
import { getOwner } from "../auth/accounts.ts";
import { pageHeaders } from "../csp.ts";
import { claudeModel, workersAiModel } from "../data/draft.ts";
import { resumeProcessing, sweepUploads } from "../data/drafts.ts";
import { createInstance, type Instance } from "../instance.ts";
import type { Settings } from "../settings.ts";
import { notReady, publicUrlFor, workerSettings, type WorkerEnv } from "./settings.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The Durable Object's paths. `/_app/` files never reach the Worker; other paths are pages. */
const SERVER_PATHS = /^\/(?:api|igloo|oauth)(?:\/|$)|^\/healthz$/;

export default {
  async fetch(request, env) {
    if (!env.IGLOO_SECRET) return notReady();
    const url = new URL(request.url);
    const publicUrl = publicUrlFor(env, request);
    if (url.pathname.startsWith(LINKS_PATH)) {
      return serveLink(env.BUCKET, linkSigner(env.IGLOO_SECRET, publicUrl), request);
    }
    if (SERVER_PATHS.test(url.pathname)) {
      return env.INSTANCE.get(env.INSTANCE.idFromName("instance")).fetch(request);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Not found\n", { status: 404 });
    }
    return page(request, env, await workerSettings(env, publicUrl));
  },
} satisfies ExportedHandler<WorkerEnv>;

/** A file from the console's build, or its one page for any address it draws itself. */
async function page(request: Request, env: WorkerEnv, settings: Settings): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  const file =
    pathname !== "/" && pathname !== "/index.html"
      ? await env.ASSETS.fetch(new Request(origin + pathname))
      : null;
  const index = await (await env.ASSETS.fetch(new Request(`${origin}/index.html`))).text();
  const headers = new Headers({
    ...pageHeaders(index, settings),
    "cache-control": "no-cache",
    ...(settings.publicUrl.startsWith("https:") && {
      "strict-transport-security": "max-age=31536000",
    }),
  });
  headers.set("content-type", file?.headers.get("content-type") ?? "text/html; charset=utf-8");
  if (file?.ok) return new Response(file.body, { headers });
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(index, { headers });
}

type Running = { publicUrl: string; inst: Instance; app: Hono<{ Bindings: Incoming }> };

/** The instance's server. There is one, named "instance". */
export class InstanceServer extends DurableObject<WorkerEnv> {
  private running?: Promise<Running>;
  private runningAt?: string;

  override async fetch(request: Request): Promise<Response> {
    const publicUrl = publicUrlFor(this.env, request);
    // Kept for the alarm, which has no request to tell the address from.
    if (this.runningAt !== publicUrl) this.ctx.storage.kv.put("publicUrl", publicUrl);
    const { app, inst } = await this.start(publicUrl);
    const response = await app.fetch(request, {});
    // The alarm waits for it, which keeps this object running until it is done.
    if (inst.processing.size > 0) await this.ctx.storage.setAlarm(Date.now());
    return response;
  }

  /** Finishes checking uploads, and once a day clears out the ones nobody finished. */
  override async alarm(): Promise<void> {
    const publicUrl = this.ctx.storage.kv.get<string>("publicUrl");
    if (!publicUrl) return;
    const { inst } = await this.start(publicUrl);
    await resumeProcessing(inst);
    const sweptAt = this.ctx.storage.kv.get<number>("sweptAt") ?? 0;
    if (Date.now() - sweptAt >= DAY_MS) {
      this.ctx.storage.kv.put("sweptAt", Date.now());
      await inst.background.run("Sweeping uploads", () => sweepUploads(inst));
    }
    await inst.background.idle();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    }
  }

  private start(publicUrl: string): Promise<Running> {
    if (this.running && this.runningAt === publicUrl) return this.running;
    this.runningAt = publicUrl;
    const running = this.create(publicUrl);
    this.running = running;
    running.catch(() => {
      if (this.running === running) this.running = this.runningAt = undefined;
    });
    return running;
  }

  private async create(publicUrl: string): Promise<Running> {
    const { env, ctx } = this;
    const settings = await workerSettings(env, publicUrl);
    if (!settings.setupCode) {
      // This object restarts often, so a code made here has to outlive it.
      settings.setupCode = ctx.storage.kv.get<string>("setupCode") ?? generateToken(12);
      ctx.storage.kv.put("setupCode", settings.setupCode);
    }
    const inst = await createInstance(settings, durableDatabase(ctx.storage), {
      opener: r2Opener(env.BUCKET, linkSigner(settings.secret, publicUrl)),
      askModel: env.IGLOO_AI_KEY
        ? claudeModel(env.IGLOO_AI_KEY)
        : env.AI &&
          workersAiModel(env.AI as { run(model: string, input: unknown): Promise<unknown> }),
      cacheBytes: settings.maxManifestBytes,
    });
    if (!env.IGLOO_SETUP_CODE && !(await getOwner(inst.db))) {
      console.log(
        `This instance has no owner yet. Open ${publicUrl}/admin and enter this setup code: ${settings.setupCode}`,
      );
    }
    if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 60_000);
    const app = createApp(inst, () => new Response("Not found\n", { status: 404 }));
    return { publicUrl, inst, app };
  }
}
