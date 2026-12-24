import type { Scope } from "@igloo/api";

/** What a token may do, from least to most. */
export const SCOPES: { id: Scope; label: string; text: string }[] = [
  { id: "read", label: "Read", text: "See and download every dataset, private ones too." },
  {
    id: "write",
    label: "Read and change",
    text: "Also add, edit and forget datasets, upload files and make share links.",
  },
  {
    id: "admin",
    label: "Everything",
    text: "Also connect and forget buckets, and rename this instance.",
  },
];
export const scopeLabel = (id: Scope) => SCOPES.find((s) => s.id === id)?.label ?? id;
