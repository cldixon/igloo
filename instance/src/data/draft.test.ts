import { describe, expect, test } from "bun:test";
import {
  claudeModel,
  draftDocs,
  draftPrompt,
  parseDraft,
  workersAiModel,
  type DraftFacts,
} from "./draft.ts";

const facts: DraftFacts = {
  slug: "usbr-flows",
  meta: { title: "USBR flows", license: "CC0-1.0" },
  files: [
    {
      path: "flows.parquet",
      size: 23383,
      format: "parquet",
      rows: 5000,
      schema: [
        { name: "station", type: "VARCHAR" },
        { name: "flow", type: "DOUBLE" },
      ],
    },
  ],
};

describe("draftPrompt", () => {
  test("gives the model the measured facts", () => {
    const prompt = draftPrompt(facts);
    expect(prompt).toContain("usbr-flows");
    expect(prompt).toContain('"rows":5000');
    expect(prompt).toContain('{"name":"flow","type":"DOUBLE"}');
    expect(prompt).toContain("CC0-1.0");
    expect(prompt).not.toContain("Current README");
  });
});

describe("parseDraft", () => {
  test("reads JSON inside a code fence with chatter around it", () => {
    const reply =
      'Sure!\n```json\n{"description":"Daily flows.","tags":["Hydrology","time series","hydrology"],"readme":"# USBR"}\n```\nHope that helps.';
    expect(parseDraft(reply)).toEqual({
      description: "Daily flows.",
      tags: ["hydrology", "time-series"],
      readme: "# USBR",
    });
  });

  test("missing fields come back empty; garbage is an error", () => {
    expect(parseDraft('{"readme":"x"}')).toEqual({ description: "", tags: [], readme: "x" });
    expect(() => parseDraft("no json here")).toThrow();
  });
});

describe("draftDocs", () => {
  const reply =
    (body: unknown, status = 200) =>
    async () =>
      Response.json(body, { status });

  test("asks the Messages API and reads the answer", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const model = claudeModel("test-key", async (url, init) => {
      seen = { url, init };
      const text = '{"description":"d","tags":["a"],"readme":"# r"}';
      return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text }] });
    });
    const draft = await draftDocs(model, {
      ...facts,
      meta: { ...facts.meta, readme: "# old readme" },
    });
    expect(draft).toEqual({ description: "d", tags: ["a"], readme: "# r" });
    expect(seen?.url).toBe("https://api.anthropic.com/v1/messages");
    expect((seen?.init.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
    const body = JSON.parse(String(seen?.init.body));
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.messages[0].content).toContain("# old readme");
  });

  test("a refusal, a bad key and an unfinished answer are errors that say so", async () => {
    await expect(draftDocs(claudeModel("k", reply({}, 401)), facts)).rejects.toThrow(
      "IGLOO_AI_KEY",
    );
    const refused = reply({ stop_reason: "refusal", content: [] });
    await expect(draftDocs(claudeModel("k", refused), facts)).rejects.toThrow("refusal");
    const chatter = reply({ stop_reason: "end_turn", content: [{ type: "text", text: "Hi" }] });
    await expect(draftDocs(claudeModel("k", chatter), facts)).rejects.toThrow("wasn't a draft");
  });

  test("Workers AI may answer with text or with JSON it parsed itself", async () => {
    const draft = { description: "d", tags: ["a"], readme: "# r" };
    for (const response of [draft, JSON.stringify(draft)]) {
      expect(await draftDocs(workersAiModel({ run: async () => ({ response }) }), facts)).toEqual(
        draft,
      );
    }
    const down = workersAiModel({ run: () => Promise.reject(new Error("no")) });
    await expect(draftDocs(down, facts)).rejects.toThrow("didn't answer");
  });
});
