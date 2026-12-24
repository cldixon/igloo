/** Who is asking: an address, or null behind a proxy nobody named, where everyone looks the same. */
export type Client = string | null;

const WINDOW_MS = 10 * 60_000;
const PER_CLIENT = 10;
/** Higher, so one stranger guessing can't keep the owner out, and still far too few to guess with. */
const IN_TOTAL = 100;

/** Wrong passwords and setup codes, counted before they are checked so that many at once don't slip by. */
export class Attempts {
  private made: { at: number; client: Client }[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** Counts one try. 0, or how many seconds to wait. */
  take(client: Client): number {
    const now = this.now();
    this.made = this.made.filter(({ at }) => at > now - WINDOW_MS);
    const mine = client === null ? [] : this.made.filter((a) => a.client === client);
    const full =
      mine.length >= PER_CLIENT ? mine : this.made.length >= IN_TOTAL ? this.made : undefined;
    if (full) return Math.max(1, Math.ceil((full[0]!.at + WINDOW_MS - now) / 1000));
    this.made.push({ at: now, client });
    return 0;
  }

  /** That one was right, so it doesn't count. */
  forgive(client: Client): void {
    const i = this.made.map((a) => a.client).lastIndexOf(client);
    if (i >= 0) this.made.splice(i, 1);
  }
}
