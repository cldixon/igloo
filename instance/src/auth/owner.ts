/** The owner's password, the setup code that lets someone choose it, and browser sessions. */
import type { AuthState } from "@igloo/api";
import { generateToken, hashToken, sameText, type SqlDatabase } from "@igloo/platform";
import { createHmac } from "node:crypto";
import { getSetting, setSetting } from "../db.ts";
import { ApiError, tooMany } from "../errors.ts";
import { Mutex } from "../util.ts";
import { Attempts, type Client } from "./attempts.ts";

export const SESSION_SECONDS = 30 * 24 * 60 * 60;

export class Owner {
  private readonly attempts = new Attempts();
  /** Checking a password takes a lot of memory on purpose, so one at a time. */
  private readonly one = new Mutex();
  private readonly code: string;

  constructor(
    private readonly db: SqlDatabase,
    private readonly options: { password?: string; setupCode?: string; secret: string },
  ) {
    this.code = options.setupCode ?? generateToken(12);
  }

  /** If IGLOO_PASSWORD was set, changed or taken away, whoever was signed in no longer is. */
  async start(): Promise<void> {
    const { password, secret } = this.options;
    const mark = password ? createHmac("sha256", secret).update(password).digest("base64url") : "";
    if (((await getSetting(this.db, "env_password")) ?? "") === mark) return;
    await this.db.batch([
      this.db.prepare("DELETE FROM sessions"),
      setSetting(this.db, "env_password", mark || null),
    ]);
  }

  async passwordFrom(): Promise<AuthState["passwordFrom"]> {
    if (this.options.password) return "env";
    return (await getSetting(this.db, "password")) ? "stored" : null;
  }

  /** What to print at start when nobody has chosen a password. Undefined: it was set from outside. */
  get madeCode(): string | undefined {
    return this.options.setupCode ? undefined : this.code;
  }

  async setUp(code: string, password: string, client: Client): Promise<string> {
    const from = await this.passwordFrom();
    if (from === "env") throw setOutside();
    if (from) throw alreadySetUp();
    await this.attempt(client, async () => {
      if (sameText(code.trim(), this.code)) return;
      throw new ApiError(401, "WrongCode", "That isn't the setup code.", {
        hint: this.madeCode
          ? "It is printed in Igloo's log when it starts."
          : "It is the value of IGLOO_SETUP_CODE.",
      });
    });
    const { meta } = await this.db
      .prepare("INSERT INTO settings (key, value) VALUES ('password', ?) ON CONFLICT DO NOTHING")
      .bind(await hashPassword(password))
      .run();
    if (meta.changes === 0) throw alreadySetUp();
    return this.startSession();
  }

  async signIn(password: string, client: Client): Promise<string> {
    await this.verify(password, client);
    return this.startSession();
  }

  /** Ends every session but the one that asked. */
  async changePassword(current: string, password: string, client: Client, session: string) {
    if (this.options.password) throw setOutside();
    await this.verify(current, client);
    const hash = await hashPassword(password);
    await this.db.batch([
      setSetting(this.db, "password", hash),
      this.db.prepare("DELETE FROM sessions WHERE hash <> ?").bind(session),
    ]);
  }

  private verify(password: string, client: Client): Promise<void> {
    return this.attempt(client, async () => {
      const right = this.options.password
        ? sameText(password, this.options.password)
        : await this.one.run("password", async () => {
            const hash = await getSetting(this.db, "password");
            return hash !== null && Bun.password.verify(password, hash);
          });
      if (!right) throw new ApiError(401, "WrongPassword", "That isn't the password.");
    });
  }

  private async attempt(client: Client, check: () => Promise<void>): Promise<void> {
    const wait = this.attempts.take(client);
    if (wait) throw tooMany(wait);
    await check();
    this.attempts.forgive(client);
  }

  // --- Sessions: a random cookie, of which only the hash is kept ---

  private async startSession(): Promise<string> {
    const token = generateToken();
    const now = Date.now();
    await this.db.batch([
      this.db
        .prepare("DELETE FROM sessions WHERE expires_at < ?")
        .bind(new Date(now).toISOString()),
      this.db
        .prepare("INSERT INTO sessions (hash, expires_at) VALUES (?, ?)")
        .bind(hashToken(token), new Date(now + SESSION_SECONDS * 1000).toISOString()),
    ]);
    return token;
  }

  /** The session's hash, if the cookie is good. */
  session(cookie: string): Promise<string | null> {
    return this.db
      .prepare("SELECT hash FROM sessions WHERE hash = ? AND expires_at > ?")
      .bind(hashToken(cookie), new Date().toISOString())
      .first<string>("hash");
  }

  async signOut(session: string): Promise<void> {
    await this.db.prepare("DELETE FROM sessions WHERE hash = ?").bind(session).run();
  }
}

const hashPassword = (password: string) => Bun.password.hash(password, "argon2id");
const alreadySetUp = () =>
  new ApiError(409, "AlreadySetUp", "This Igloo already has a password.", {
    hint: "Sign in with it.",
  });
const setOutside = () =>
  new ApiError(409, "SetByEnvironment", "The password is set with IGLOO_PASSWORD.", {
    hint: "Change that variable and restart Igloo.",
  });
