/**
 * The Jetstream consumer: how the site hears within seconds that a record
 * changed.
 *
 * Jetstream can carry the whole network, and an earlier project paid for
 * exactly that. So this is written to be unable to:
 *
 * - it asks for igloo's own collections only, and won't start without them;
 * - there is one per process, and only when switched on;
 * - an event for any other collection, or more data than the ceiling allows,
 *   means something is wrong upstream: it disconnects and stays disconnected
 *   until the server restarts;
 * - what it hears is only a hint. It stores no events, and can drop some: the
 *   daily reconcile finds whatever was missed.
 *
 * Two endpoints speak slightly different dialects. `/subscribe` sends every
 * account's identity and account events to every subscriber whatever is asked
 * for (about 5 KB/s, network-wide). `…subscribeEvents` can leave those out,
 * and then an idle stream is silent. The URL's path decides which is spoken.
 */
import { NAMESPACE, formatAtUri } from "@igloo/lexicon";
import { getSetting, setSetting, type SqlDatabase } from "@igloo/platform";
import type { JetstreamSettings } from "./settings.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const CURSOR_KEY = "jetstream_cursor";

export const JETSTREAM_DEFAULTS = {
  /** Oldest cursor replayed. */
  maxReplayMs: 24 * HOUR,
  /** On reconnect, start a little early so nothing in flight is lost. */
  rewindMs: 5 * SECOND,
  flushMs: SECOND,
  saveCursorMs: 10 * SECOND,
  logMs: 5 * MINUTE,
  /** With nothing heard for this long, the connection is presumed dead. */
  silenceMs: 15 * MINUTE,
  backoffMinMs: SECOND,
  backoffMaxMs: 5 * MINUTE,
  /** A connection must last this long before the backoff starts over. */
  stableMs: MINUTE,
  /** The byte rate is averaged over this long. */
  rateWindowMs: MINUTE,
  maxQueue: 1000,
  /** Asked of the server: igloo's records fit well under this. */
  maxMessageBytes: 256 * 1024,
};
export type JetstreamTuning = typeof JETSTREAM_DEFAULTS;

export type JetstreamDeps = {
  db: SqlDatabase;
  /** Queue re-fetches of these records; returns how many were refused. */
  onRecords: (uris: string[]) => Promise<number>;
  /** An account changed its handle, or came or went. Called for every account on the network. */
  onAccounts: (dids: string[]) => Promise<void>;
  /** Events were skipped, so a reconcile is due. */
  onGap: () => Promise<void>;
  tuning?: Partial<JetstreamTuning>;
  random?: () => number;
};

export type JetstreamStats = {
  state: "off" | "connecting" | "connected" | "waiting" | "tripped" | "stopped";
  /** Why the guard disconnected for good. */
  tripped: string | null;
  events: number;
  bytes: number;
  records: number;
  dropped: number;
  connects: number;
  connectedAt: string | null;
  lastEventAt: string | null;
  cursor: string | null;
  collections: readonly string[];
  maxKbps: number;
};

export type JetstreamMessage = {
  kind: string;
  did: string;
  timeUs: number;
  collection?: string;
  rkey?: string;
};

/** The one consumer in this process. */
let active: JetstreamConsumer | null = null;

export class JetstreamConsumer {
  private readonly t: JetstreamTuning;
  private readonly wanted: ReadonlySet<string>;
  private state: JetstreamStats["state"] = "off";
  private tripped: string | null = null;
  private ws: WebSocket | null = null;
  /** Microseconds of stream time everything up to has been handed over. */
  private cursor: number | null = null;
  private savedCursor: number | null = null;
  private records = new Set<string>();
  private accounts = new Set<string>();
  private flushing: Promise<void> | null = null;
  private failures = 0;
  private connectedAt: number | null = null;
  private lastEventAt: number | null = null;
  /** When the connection was last known to be alive: opened, or something arrived. */
  private lastHeardAt = 0;
  private window = { startedAt: 0, streamStart: 0, streamNow: 0, bytes: 0 };
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly total = { events: 0, bytes: 0, records: 0, dropped: 0, connects: 0 };
  private logged = { events: 0, bytes: 0, records: 0, dropped: 0 };

  constructor(
    private readonly settings: JetstreamSettings,
    private readonly deps: JetstreamDeps,
  ) {
    this.t = { ...JETSTREAM_DEFAULTS, ...deps.tuning };
    this.wanted = new Set(settings.collections);
  }

  async start(): Promise<void> {
    if (!this.settings.enabled) return;
    assertOwnCollections(this.settings.collections);
    if (active) throw new Error("Jetstream: a consumer is already running in this process");
    active = this;
    try {
      const saved = Number(await getSetting(this.deps.db, CURSOR_KEY));
      this.cursor = this.savedCursor = Number.isSafeInteger(saved) && saved > 0 ? saved : null;
    } catch (error) {
      active = null;
      throw error;
    }
    this.every(this.t.flushMs, () => this.flush());
    this.every(this.t.logMs, () => this.log());
    this.every(Math.min(this.t.silenceMs / 4, MINUTE), () => this.checkSilence());
    console.log(
      `Jetstream: on, for ${[...this.wanted].join(", ")}; at most ${this.settings.maxKbps} KB/s`,
    );
    await this.connect();
  }

  async stop(): Promise<void> {
    if (this.state === "off" || this.state === "stopped") return;
    if (this.state !== "tripped") this.state = "stopped";
    this.disconnect();
    await this.flush(true);
    if (active === this) active = null;
  }

  stats(): JetstreamStats {
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    return {
      state: this.state,
      tripped: this.tripped,
      ...this.total,
      connectedAt: iso(this.connectedAt),
      lastEventAt: iso(this.lastEventAt),
      cursor: iso(this.cursor === null ? null : this.cursor / 1000),
      collections: this.settings.collections,
      maxKbps: this.settings.maxKbps,
    };
  }

  private async connect(): Promise<void> {
    if (this.state === "stopped" || this.state === "tripped") return;
    this.state = "connecting";
    const now = Date.now();
    const oldest = (now - this.t.maxReplayMs) * 1000;
    if (this.cursor !== null && this.cursor < oldest) {
      console.warn(
        `Jetstream: the saved cursor is ${Math.round((now - this.cursor / 1000) / HOUR)} h old; ` +
          "skipping ahead and leaving the gap to the reconcile",
      );
      this.cursor = oldest + this.t.rewindMs * 1000;
      await this.deps.onGap().catch((error) => console.error("Jetstream: no reconcile", error));
      // stop() may have been called while that ran.
      if ((this.state as string) !== "connecting") return;
    }
    const from = this.cursor === null ? null : this.cursor - this.t.rewindMs * 1000;
    const url = subscribeUrl(this.settings, from, this.t.maxMessageBytes);
    this.window = {
      startedAt: now,
      streamStart: from ?? now * 1000,
      streamNow: from ?? now * 1000,
      bytes: 0,
    };

    // Bun reads no proxy settings for WebSockets by itself.
    const proxy = url.startsWith("wss:") ? process.env.HTTPS_PROXY : undefined;
    const ws = new WebSocket(url, (proxy ? { proxy } : undefined) as never);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return ws.close();
      this.state = "connected";
      this.connectedAt = this.lastHeardAt = Date.now();
      this.total.connects++;
      console.log(
        `Jetstream: connected${from === null ? "" : `, from ${new Date(from / 1000).toISOString()}`}`,
      );
    };
    ws.onmessage = (event) => {
      if (this.ws === ws) this.receive(event.data);
    };
    ws.onclose = (event) => {
      if (this.ws === ws)
        this.reconnect(`closed (${event.code}${event.reason && ` ${event.reason}`})`);
    };
    // An error is always followed by a close, except when connecting fails outright.
    ws.onerror = () => {
      if (this.ws === ws && ws.readyState !== WebSocket.OPEN) this.reconnect("couldn't connect");
    };
  }

  private reconnect(why: string): void {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    if (this.connectedAt !== null && Date.now() - this.connectedAt >= this.t.stableMs) {
      this.failures = 0;
    }
    this.connectedAt = null;
    this.state = "waiting";
    const ceiling = Math.min(this.t.backoffMinMs * 2 ** this.failures, this.t.backoffMaxMs);
    this.failures = Math.min(this.failures + 1, 30);
    const wait = ceiling / 2 + ((this.deps.random ?? Math.random)() * ceiling) / 2;
    console.warn(`Jetstream: ${why}; trying again in ${(wait / 1000).toFixed(1)} s`);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.connect().catch((error) => this.reconnect(String(error)));
    }, wait);
    this.timers.add(timer);
  }

  private receive(data: unknown): void {
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : (data as ArrayBuffer).byteLength;
    this.total.events++;
    this.total.bytes += bytes;
    this.lastEventAt = this.lastHeardAt = Date.now();
    // Count first: a flood of anything, readable or not, has to trip the guard.
    const message = typeof data === "string" ? parseMessage(data) : null;
    if (this.overCeiling(bytes, message?.timeUs)) {
      return this.trip(
        `more than ${this.settings.maxKbps} KB/s is arriving (IGLOO_JETSTREAM_MAX_KBPS)`,
      );
    }
    if (!message) return;

    if (message.kind === "commit") {
      if (!message.collection || !this.wanted.has(message.collection)) {
        return this.trip(`an event arrived for ${message.collection}, which was not asked for`);
      }
      if (this.records.size >= this.t.maxQueue) this.total.dropped++;
      else {
        this.total.records++;
        this.records.add(
          formatAtUri({
            did: message.did,
            collection: message.collection,
            rkey: message.rkey ?? "",
          }),
        );
      }
    } else if (message.kind === "identity" || message.kind === "account") {
      if (this.accounts.size < this.t.maxQueue) this.accounts.add(message.did);
    }
    // Never past now, or a bad clock upstream would make the next replay skip.
    this.cursor = Math.max(this.cursor ?? 0, Math.min(message.timeUs, Date.now() * 1000));
  }

  /**
   * Bytes per second, averaged over a window. While catching up after a gap,
   * hours of the stream arrive in seconds, so the time that counts is the
   * larger of the time passed here and the time passed in the stream.
   */
  private overCeiling(bytes: number, timeUs: number | undefined): boolean {
    const now = Date.now();
    const w = this.window;
    if (timeUs) w.streamNow = Math.max(w.streamNow, Math.min(timeUs, now * 1000));
    const elapsed = Math.max(now - w.startedAt, (w.streamNow - w.streamStart) / 1000);
    w.bytes += bytes;
    const allowed = (this.settings.maxKbps * 1024 * Math.max(elapsed, this.t.rateWindowMs)) / 1000;
    if (w.bytes > allowed) return true;
    if (elapsed >= this.t.rateWindowMs) {
      this.window = {
        startedAt: now,
        streamStart: w.streamNow,
        streamNow: w.streamNow,
        bytes: 0,
      };
    }
    return false;
  }

  private trip(why: string): void {
    this.state = "tripped";
    this.tripped = why;
    this.disconnect();
    console.error(
      `Jetstream: DISCONNECTED FOR GOOD: ${why}. ` +
        "It stays off until the server restarts; notify calls and the daily reconcile carry on.",
    );
    void this.flush(true);
  }

  private disconnect(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    const ws = this.ws;
    this.ws = null;
    this.connectedAt = null;
    // terminate() drops the socket at once; close() would keep reading until the server agrees.
    if (ws) (ws as WebSocket & { terminate?: () => void }).terminate?.() ?? ws.close();
  }

  private checkSilence(): void {
    if (this.state !== "connected" || Date.now() - this.lastHeardAt < this.t.silenceMs) return;
    // Anything from before this connection opened has been replayed on it by now.
    const opened = this.connectedAt! * 1000;
    if (this.cursor === null || this.cursor < opened) this.cursor = opened;
    this.reconnect("nothing heard for a while");
  }

  /** Hand over what has arrived, then save the cursor: in that order, so a crash repeats work. */
  private flush(force = false): Promise<void> {
    const after = this.flushing ?? Promise.resolve();
    if (this.flushing && !force) return this.flushing;
    const flushing = after
      .then(async () => {
        const cursor = this.cursor;
        const records = [...this.records];
        const accounts = [...this.accounts];
        this.records.clear();
        this.accounts.clear();
        try {
          if (accounts.length > 0) await this.deps.onAccounts(accounts);
          if (records.length > 0) this.total.dropped += await this.deps.onRecords(records);
        } catch (error) {
          // Keep them for the next try; the cursor stays where it was.
          for (const uri of records) this.records.add(uri);
          for (const did of accounts) this.accounts.add(did);
          throw error;
        }
        const due =
          cursor !== null &&
          (force ||
            records.length > 0 ||
            cursor - (this.savedCursor ?? 0) >= this.t.saveCursorMs * 1000);
        if (due && cursor !== this.savedCursor) {
          await setSetting(this.deps.db, CURSOR_KEY, String(cursor));
          this.savedCursor = cursor;
        }
      })
      .catch((error) => console.error("Jetstream: couldn't hand over events", error))
      .finally(() => {
        if (this.flushing === flushing) this.flushing = null;
      });
    this.flushing = flushing;
    return flushing;
  }

  private log(): void {
    const since = (key: keyof typeof this.logged) => this.total[key] - this.logged[key];
    const line =
      `Jetstream: ${this.state}; last ${this.t.logMs / MINUTE} min: ${since("events")} events, ` +
      `${since("bytes")} bytes, ${since("records")} igloo records, ${since("dropped")} dropped`;
    if (since("dropped") > 0) console.warn(line);
    else console.log(line);
    const { events, bytes, records, dropped } = this.total;
    this.logged = { events, bytes, records, dropped };
  }

  private every(ms: number, run: () => unknown): void {
    const timer = setInterval(run, ms);
    this.timers.add(timer);
  }
}

/** An empty list means "everything" to Jetstream. That must never be sent. */
export function assertOwnCollections(collections: readonly string[]): void {
  if (collections.length === 0) {
    throw new Error("Jetstream: refusing to start without a list of collections");
  }
  for (const collection of collections) {
    if (!collection.startsWith(`${NAMESPACE}.`) || collection.includes("*")) {
      throw new Error(`Jetstream: refusing to subscribe to ${collection}`);
    }
  }
}

const isV2 = (url: URL) => url.pathname.endsWith("/network.bsky.jetstream.subscribeEvents");

export function subscribeUrl(
  { url: base, collections }: Pick<JetstreamSettings, "url" | "collections">,
  cursorUs: number | null,
  maxMessageBytes = JETSTREAM_DEFAULTS.maxMessageBytes,
): string {
  assertOwnCollections(collections);
  const url = new URL(base);
  // Nothing from the setting survives: a stray filter there could widen the stream.
  url.search = "";
  if (isV2(url)) {
    url.searchParams.append("kinds", "commit");
    for (const c of collections) url.searchParams.append("collections", c);
  } else {
    for (const c of collections) url.searchParams.append("wantedCollections", c);
  }
  // Compression needs a zstd dictionary, which Bun can't use, so it is not asked for.
  url.searchParams.set("maxMessageSizeBytes", String(maxMessageBytes));
  if (cursorUs !== null) url.searchParams.set("cursor", String(Math.floor(cursorUs)));
  return url.toString();
}

/** Read either dialect. Null for anything unrecognised. */
export function parseMessage(data: string): JetstreamMessage | null {
  let json: any;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const v2 = json.payload;
  const event = v2
    ? {
        did: v2.did,
        kind: String(v2.$type).split("#")[1],
        timeUs: Date.parse(v2.witnessedAt ?? v2.time) * 1000,
        collection: v2.collection,
        rkey: v2.rkey,
      }
    : {
        did: json.did,
        kind: json.kind,
        timeUs: json.time_us,
        collection: json.commit?.collection,
        rkey: json.commit?.rkey,
      };
  if (typeof event.did !== "string" || typeof event.kind !== "string") return null;
  return Number.isFinite(event.timeUs) && event.timeUs > 0 ? event : null;
}
