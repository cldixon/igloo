<script lang="ts">
  import {
    cell,
    identifier,
    loadDuckDB,
    reader,
    type DuckDB,
    type Result,
    type Table,
  } from "@igloo/query";
  import { Button, plural } from "@igloo/ui";

  /** SQL over a dataset's files, run by DuckDB in this browser. */
  let { tables }: { tables: Table[] } = $props();

  const MAX_ROWS = 500;
  const first = (t: Table) => `SELECT *\nFROM ${identifier(t.name)}\nLIMIT 100;`;
  // svelte-ignore state_referenced_locally
  let sql = $state(first(tables[0]!));
  let phase = $state<"idle" | "loading" | "running">("idle");
  let result = $state<Result | null>(null);
  let took = $state(0);
  let error = $state<string | null>(null);
  let field: HTMLTextAreaElement;

  let db: Promise<DuckDB> | null = null;
  const made = new Set<string>();

  /** Each file becomes a view when a query first mentions it, as even that reads a little of it. */
  async function define(duck: DuckDB, text: string): Promise<unknown> {
    let unreadable: unknown;
    for (const t of tables) {
      if (made.has(t.name) || !text.toLowerCase().includes(t.name.toLowerCase())) continue;
      try {
        await duck.query(
          `CREATE OR REPLACE VIEW ${identifier(t.name)} AS SELECT * FROM ${reader(t.url, t.format)}`,
        );
        made.add(t.name);
      } catch (e) {
        // The query may not need this one after all.
        unreadable ??= e;
      }
    }
    return unreadable;
  }

  async function run() {
    if (phase !== "idle") return;
    error = null;
    phase = db ? "running" : "loading";
    try {
      db ??= loadDuckDB();
      const duck = await db.catch((e) => {
        db = null;
        throw new Error(
          `DuckDB couldn't be loaded from cdn.jsdelivr.net: ${e instanceof Error ? e.message : e}`,
        );
      });
      phase = "running";
      const began = performance.now();
      const unreadable = await define(duck, sql);
      result = await duck.query(sql).catch((e) => {
        throw unreadable ?? e;
      });
      took = Math.round(performance.now() - began);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      result = null;
    }
    phase = "idle";
  }

  function use(t: Table) {
    sql = first(t);
    field.focus();
  }
</script>

<div class="ground grid gap-4 rounded-card p-5" data-testid="query">
  <textarea
    bind:this={field}
    bind:value={sql}
    class="input code"
    rows="5"
    spellcheck="false"
    aria-label="SQL query"
    onkeydown={(e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void run();
      }
    }}></textarea>
  <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
    <Button variant="primary" onclick={run} disabled={phase !== "idle"}>Run query</Button>
    <span role="status" class="data text-muted">
      {#if phase === "loading"}Loading DuckDB, once…
      {:else if phase === "running"}Running…
      {:else if result}{plural(result.rows.length, "row")} in {took} ms{result.rows.length >
        MAX_ROWS
          ? `, showing ${MAX_ROWS}`
          : ""}
      {:else if !error}or press Ctrl or ⌘ with Enter{/if}
    </span>
  </div>
  {#if error}<p role="alert" class="data break-words whitespace-pre-wrap text-danger">
      {error}
    </p>{/if}
  {#if result}
    <div class="table-scroll max-h-[28rem] overflow-y-auto">
      <table class="table data-table">
        <caption class="sr-only">Result</caption>
        <thead>
          <tr>
            {#each result.columns as c, i (i)}<th scope="col" class="normal-case! tracking-normal!"
                >{c}</th
              >{/each}
          </tr>
        </thead>
        <tbody>
          {#each result.rows.slice(0, MAX_ROWS) as row, i (i)}
            <tr>
              {#each row as value, j (j)}<td
                  class="max-w-80 truncate {value == null ? 'text-muted' : ''}">{cell(value)}</td
                >{/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
  <div class="grid gap-1.5 border-t border-line-soft pt-4 text-meta">
    <span class="text-muted">Each file is a table. Choose one to start from it:</span>
    <ul class="flex flex-wrap gap-x-4 gap-y-1">
      {#each tables as t (t.name)}<li>
          <button type="button" class="data break-all link" title={t.path} onclick={() => use(t)}
            >{t.name}</button
          >
        </li>{/each}
    </ul>
  </div>
</div>
<p class="text-meta text-muted">
  Queries run in your browser with DuckDB, which reads only the parts of the files it needs.
</p>
