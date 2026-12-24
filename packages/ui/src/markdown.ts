import MarkdownIt, { type Env as ParserEnv, type Token } from "markdown-it";

/** A README in a record is at most 50,000 bytes. Anything longer is shown as plain text. */
export const MAX_MARKDOWN_BYTES = 50_000;
/** Quotes and lists inside each other, deeper than anyone writes them. */
const MAX_NESTING = 20;
/** A README that takes longer than this to parse is shown as plain text. Finishing one that made
 *  it in time (addresses, the HTML) takes time in proportion to its length: under half a second. */
const BUDGET_MS = 100;

class TooSlow extends Error {}
let deadline = Infinity;
let steps = 0;

/** A parser rule that never matches. The parser tries it at every step, so it can stop the parse. */
function watchTheClock(): boolean {
  if ((++steps & 63) === 0 && performance.now() > deadline) throw new TooSlow();
  return false;
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

type Env = ParserEnv & { resolve?: (path: string) => string };

function target(href: string, { resolve }: Env): string | null {
  const h = href.trim();
  if (/^(https?:|mailto:)/i.test(h) || h.startsWith("#")) return h;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h) || /^[/\\]{2}/.test(h)) return null;
  if (!resolve) return null;
  const [path, hash] = h.split("#", 2);
  return resolve(path!.replace(/^\.\//, "")) + (hash ? `#${hash}` : "");
}

/** The parser's types allow numbers as attribute values. */
const attr = (token: Token, name: string) => {
  const value = token.attrGet(name);
  return value === null ? null : String(value);
};

const opening = (url: string, title: string | null) =>
  `<a href="${escape(url)}"${title ? ` title="${escape(title)}"` : ""} rel="nofollow noopener">`;

const md = new MarkdownIt({ html: false, linkify: true, maxNesting: MAX_NESTING });
// Only addresses that say http:// or https://, not every word with a dot in it.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
// Which addresses are allowed is decided below, where the link is written.
md.validateLink = () => true;
md.block.ruler.before("table", "clock", watchTheClock, {
  alt: ["paragraph", "reference", "blockquote", "list"],
});
md.inline.ruler.before("text", "clock", watchTheClock);

// Links with an address that isn't allowed keep their text only. Links can't be nested, so what the
// opening tag decided holds until the closing one.
md.renderer.rules.link_open = (tokens, i, _options, env: Env = {}) => {
  const url = target(attr(tokens[i]!, "href") ?? "", env);
  if (url) return opening(url, attr(tokens[i]!, "title"));
  for (let j = i + 1; j < tokens.length; j++) {
    if (tokens[j]!.type === "link_close") {
      tokens[j]!.hidden = true;
      break;
    }
  }
  return "";
};
md.renderer.rules.link_close = (tokens, i) => (tokens[i]!.hidden ? "" : "</a>");
// Never an <img>: loading one tells whoever hosts it who is reading.
md.renderer.rules.image = (tokens, i, options, env: Env = {}, self) => {
  const token = tokens[i]!;
  const label = escape(self.renderInlineAsText(token.children ?? [], options, env) || "image");
  const url = target(attr(token, "src") ?? "", env);
  // Inside a link, that link is the one that counts.
  let j = i - 1;
  while (j >= 0 && tokens[j]!.type !== "link_open" && tokens[j]!.type !== "link_close") j--;
  const inLink = tokens[j]?.type === "link_open";
  return url && !inLink ? `${opening(url, attr(token, "title"))}${label}</a>` : label;
};

const plain = (text: string) => `<pre class="whitespace-pre-wrap">${escape(text)}</pre>`;

/**
 * README markdown to HTML. READMEs come from other people's records, so raw HTML is shown as text
 * and only http(s), mailto and in-page links survive. Images become plain links, so a README can't
 * make a reader's browser contact a server its author chose. Relative links resolve through
 * `resolve`, so a README can point at files next to it.
 *
 * It always answers, and soon: a README that is too long, too deep or too slow is shown as plain
 * text instead.
 */
export function renderMarkdown(text: string, resolve?: (path: string) => string): string {
  if (
    text.length > MAX_MARKDOWN_BYTES ||
    new TextEncoder().encode(text).length > MAX_MARKDOWN_BYTES
  ) {
    return plain(text);
  }
  deadline = performance.now() + BUDGET_MS;
  steps = 0;
  try {
    return md.render(text, { resolve } satisfies Env);
  } catch {
    return plain(text);
  }
}

/** sha256 of bytes, as hex, in the browser. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
