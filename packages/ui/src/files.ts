/** Files picked or dropped in the browser, with their paths inside the dataset. */
export type PickedFile = { path: string; file: File };

/** What file managers leave in folders, which nobody means to publish. */
const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/;

/**
 * Everything in a drop: files, and the contents of dropped folders. A single
 * dropped folder's own name is left out of the paths, so dropping "daily/"
 * gives "data.parquet", not "daily/data.parquet".
 */
export async function droppedFiles(transfer: DataTransfer): Promise<PickedFile[]> {
  const entries = [...transfer.items]
    .map((item) => item.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) return [...transfer.files].map((file) => ({ path: file.name, file }));
  const files: PickedFile[] = [];
  const strip = entries.length === 1 && entries[0]!.isDirectory;
  for (const entry of entries) await walk(entry, strip ? "" : entry.name, files);
  return files.filter(({ path }) => !JUNK.test(path));
}

async function walk(entry: FileSystemEntry, path: string, out: PickedFile[]) {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    out.push({ path, file });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (;;) {
    // A reader hands out a folder's entries a hundred or so at a time.
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) break;
    for (const child of batch) await walk(child, path ? `${path}/${child.name}` : child.name, out);
  }
}

/** Files from an <input type="file">, folder pickers included. */
export function pickedFiles(list: Iterable<File>): PickedFile[] {
  return [...list]
    .map((file) => {
      // A picked folder's paths start with the folder's own name; drop it.
      const inside = file.webkitRelativePath?.split("/").slice(1).join("/");
      return { path: inside || file.name, file };
    })
    .filter(({ path }) => !JUNK.test(path));
}
