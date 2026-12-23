/**
 * AI drafts of a dataset's prose: a README (with a column table), a short
 * description and tags. The facts (file names, sizes, row counts, column types)
 * are measured; the model only writes words around them, and the owner reviews
 * everything before saving. Nothing here is saved. Needs IGLOO_AI_KEY.
 */
import type { DatasetMeta, ManifestFile } from "@igloo/lexicon";
import { ApiError } from "../errors.ts";

export const DRAFT_MODEL = "claude-haiku-5-5";

/** The model needs examples of the files, not all 100,000. */
const MAX_FILES = 50;
const MAX_COLUMNS = 100;

export type DraftFacts = {
  slug: string;
  meta: DatasetMeta;
  files: Pick<ManifestFile, "path" | "size" | "format" | "rows" | "schema">[];
};

export type Draft = {
  description: string;
  tags: string[];
  readme: string;
};

/** What the model is told: only measured facts, and what the owner has written. */
export function draftPrompt({ slug, meta, files: all }: DraftFacts): string {
  const files = all.slice(0, MAX_FILES).map((f) => ({
    path: f.path,
    bytes: f.size,
    format: f.format,
    rows: f.rows,
    columns: f.schema?.slice(0, MAX_COLUMNS),
  }));
  return [
    "You are helping someone publish a dataset. Draft documentation for it from the facts below.",
    "Only state what the facts support. Where something isn't known (where the data came from,",
    "how it was collected), write a short TODO for the owner instead of guessing.",
    "",
    `Dataset name: ${slug}`,
    meta.title ? `Title: ${meta.title}` : "",
    meta.description ? `Owner's description: ${meta.description}` : "",
    meta.license ? `License: ${meta.license}` : "",
    meta.readme ? `Current README:\n${meta.readme.slice(0, 4000)}` : "",
    `Files (measured${all.length > files.length ? `, the first ${files.length} of ${all.length}` : ""}): ${JSON.stringify(files)}`,
    "",
    "Reply with JSON only, no other text, in this shape:",
    '{"description": "one or two plain sentences",',
    ' "tags": ["2 to 6 lowercase tags, words joined with dashes"],',
    ' "readme": "markdown: a title, an overview, a Files section, a table of each file\'s',
    "   columns with name, type and a short description of what the column likely holds",
    '   (say \\"likely\\" where you are inferring from the name), and a Usage section with a',
    '   DuckDB SQL example"}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Pull the JSON object out of a model reply, tolerating code fences and chatter. */
export function parseDraft(reply: string): Draft {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The model didn't return a draft");
  const raw = JSON.parse(reply.slice(start, end + 1)) as Partial<Record<keyof Draft, unknown>>;
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .map((t) =>
          String(t)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, ""),
        )
        .filter((t) => t.length > 0 && t.length <= 40)
        .slice(0, 6)
    : [];
  return {
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, 3000) : "",
    tags: [...new Set(tags)],
    readme: typeof raw.readme === "string" ? raw.readme.trim() : "",
  };
}

/** Ask the model. `fetch` is there for tests. */
export async function draftDocs(
  key: string,
  facts: DraftFacts,
  doFetch: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Draft> {
  const failed = (why: string) =>
    new ApiError(
      502,
      "DraftFailed",
      `Couldn't get a draft: ${why}. Try again, or write it yourself.`,
    );
  let res: Response;
  try {
    res = await doFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: DRAFT_MODEL,
        max_tokens: 16_000,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: draftPrompt(facts) }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw failed("the AI service didn't answer");
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw failed(
      res.status === 401 ? "IGLOO_AI_KEY was refused" : `the AI service answered ${res.status}`,
    );
  }
  const { stop_reason, content } = (await res.json()) as {
    stop_reason: string;
    content: { type: string; text?: string }[];
  };
  if (stop_reason !== "end_turn") throw failed(`the model stopped early (${stop_reason})`);
  try {
    return parseDraft(content.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : [])).join(""));
  } catch {
    throw failed("the model's answer wasn't a draft");
  }
}
