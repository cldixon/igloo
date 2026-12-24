import type { CheckResult, CheckStep } from "@igloo/api";
import type { ChecklistItem } from "@igloo/ui";

const LABELS: Record<CheckStep, string> = {
  reach: "Reach the service",
  key: "Accept the key",
  bucket: "Find the bucket",
  list: "List its files",
  read: "Read part of a file",
  write: "Add a file, and take it away again",
};

/** A check's steps as a checklist, or the steps to come while it runs. */
export function checklist(check: CheckResult | null, write = false): ChecklistItem[] {
  if (!check) {
    const steps: CheckStep[] = ["reach", "key", "bucket", "list", "read"];
    if (write) steps.push("write");
    return steps.map((id) => ({ id, label: LABELS[id], status: "wait" }));
  }
  return check.steps.map(({ step, status, problem }) => ({
    id: step,
    label: LABELS[step],
    status,
    ...(problem && { message: problem.message, hint: problem.hint }),
  }));
}
