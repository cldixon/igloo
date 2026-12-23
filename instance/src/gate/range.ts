/**
 * One byte range from a Range header, cut to the file. Null means "send it all":
 * no header, several ranges, or one we don't understand, which HTTP says to ignore.
 */
export function parseRange(
  header: string | null,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const [first, last] = [match[1], match[2]].map((n) => (n ? Number(n) : null));
  if (first === null) {
    const length = Math.min(last!, size);
    return length === 0 ? "unsatisfiable" : { offset: size - length, length };
  }
  if (last !== null && last < first!) return null;
  if (first! >= size) return "unsatisfiable";
  return { offset: first!, length: Math.min(last ?? size - 1, size - 1) - first! + 1 };
}
