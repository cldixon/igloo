import { describe, expect, test } from "bun:test";
import { MAX_MARKDOWN_BYTES, renderMarkdown } from "./markdown.js";

describe("renderMarkdown", () => {
  test("renders markdown", () => {
    expect(renderMarkdown("# Title\n\n*hi*")).toContain("<h1>Title</h1>");
  });

  test("raw HTML from a README is shown as text", () => {
    const html = renderMarkdown("<script>alert(1)</script>\n\nok <img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });

  test("only http(s), mailto and in-page links survive", () => {
    const html = renderMarkdown(
      "[a](javascript:alert(1)) [b](https://example.com) [c](mailto:x@y.z) [d](#top) [e](//evil.test)",
    );
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("//evil.test");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="mailto:x@y.z"');
    expect(html).toContain('href="#top"');
  });

  test("relative links and images resolve inside the data dir", () => {
    const resolve = (path: string) =>
      `https://data.test/api/download?path=wiki%2F${encodeURIComponent(path)}`;
    const html = renderMarkdown("[license](./LICENSE) ![chart](plots/a.png)", resolve);
    expect(html).toContain('href="https://data.test/api/download?path=wiki%2FLICENSE"');
    expect(html).toContain('href="https://data.test/api/download?path=wiki%2Fplots%2Fa.png"');
    // Without a resolver, relative links are dropped rather than pointing somewhere wrong.
    expect(renderMarkdown("[x](data.csv)")).not.toContain("href");
  });

  test("images are links, never loaded", () => {
    const html = renderMarkdown(
      '![chart](https://tracker.test/a.png "t") ![](https://tracker.test/b.png) [![badge](https://x.test/c.svg)](https://x.test) ![d](data:image/png;base64,AA==)\n\n![ref][r]\n\n[r]: https://tracker.test/d.png',
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("src=");
    expect(html).toContain('<a href="https://tracker.test/a.png" title="t"');
    expect(html).toContain(">chart</a>");
    expect(html).toContain(">image</a>");
    expect(html).not.toContain("data:image");
  });
});

describe("hostile READMEs", () => {
  const fill = (s: string) => s.repeat(Math.ceil(MAX_MARKDOWN_BYTES / s.length)).slice(0, 49_999);
  const lines = (n: number, line: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => line(i)).join("\n");

  // Each of these made some Markdown parser take seconds, or fail.
  const inputs: Record<string, string> = Object.fromEntries(
    [
      ..."[]*_`<&\\~|(!",
      "[a](",
      "![",
      "](",
      "[a][",
      "*a ",
      "**a_",
      "*a_ ",
      "***a ",
      "`a``",
      "> ",
      "- ",
      "1. ",
      "> - ",
      "<!--",
      "<a ",
      "<x@y>",
      "[a]: b\n",
      '[a](b "',
      "~~~",
      "```\n",
      "\n",
      "\t",
      "https://",
      "http://a.b/http://a.b/",
    ].map((s) => [JSON.stringify(s), fill(s)]),
  );
  inputs["brackets that close"] = "[".repeat(24_999) + "]".repeat(24_999);
  inputs["emphasis that closes"] = "*a".repeat(12_000) + "b*".repeat(12_000);
  inputs["backticks of every length"] = lines(300, (i) => "`".repeat(i + 1));
  inputs["lists in lists"] = lines(300, (i) => " ".repeat(i) + "- a");
  inputs["quotes in quotes, again and again"] = `${"> ".repeat(50)}a\n`.repeat(490);
  inputs["a wide table"] =
    `|${"a|".repeat(8000)}\n|${"-|".repeat(8000)}\n${"|a\n".repeat(5000)}`.slice(0, 49_999);
  inputs["many references"] = lines(2000, (i) => `[a${i}]: b`) + "\n\n" + "[a1] ".repeat(3000);
  inputs["far too long"] = "[a](".repeat(1_000_000);

  for (const [name, input] of Object.entries(inputs)) {
    test(`answers soon: ${name}`, () => {
      const start = performance.now();
      const html = renderMarkdown(input);
      expect(performance.now() - start).toBeLessThan(900);
      expect(html).not.toMatch(/<(img|script|!--)|<a (?!href="(https?:|mailto:))/);
    });
  }

  test("what is too long is shown whole, as text", () => {
    const html = renderMarkdown("<b>é</b>".repeat(MAX_MARKDOWN_BYTES / 8));
    expect(html).toStartWith("<pre");
    expect(html).not.toContain("<b>");
  });

  test("a hostile README doesn't affect the next one", () => {
    renderMarkdown(fill("**a_"));
    expect(renderMarkdown("*hi*")).toBe("<p><em>hi</em></p>\n");
  });

  test("addresses in disguise are dropped", () => {
    const html = renderMarkdown(
      "[a](java&#115;cript:x) [b](JaVaScRiPt:x) [c](\\\\\\\\evil.test) [d](data:text/html,x) [e][r] <vbscript:x> [f](<java\tscript:x>)\n\n[r]: javascript:x",
    );
    expect(html).not.toContain("<a");
  });

  test("titles and addresses can't leave their attributes", () => {
    const html = renderMarkdown(`[a](https://a.test/"onclick="x '"onmouseover="x')`);
    expect(html).not.toMatch(/"\s*on/);
  });
});
