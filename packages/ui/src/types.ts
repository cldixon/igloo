export type Crumb = { label: string; href?: string };

/** Pages under one heading in the console's SideNav. */
export type NavGroup = {
  label: string;
  items: { label: string; href: string; current?: boolean; count?: number }[];
};

export type TabItem = { id: string; label: string; href: string; count?: number };

/** One line of a Checklist. */
export type ChecklistItem = {
  id: string;
  label: string;
  status: "pass" | "fail" | "skip" | "wait";
  /** What went wrong. */
  message?: string;
  /** What to do about it. */
  hint?: string;
};
