import type { Dataset, ErrorBody, PublicDataset, Status } from "@igloo/shared";

/** The console API: instance/docs/console-api.md. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(body.message);
  }
}

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const res = await fetcher(path, {
    method,
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const failed: ErrorBody = { error: "Failed", message: `The server answered ${res.status}` };
    throw new ApiError(res.status, { ...failed, ...data });
  }
  return data as T;
}

export const getStatus = (fetcher?: typeof fetch) =>
  request<Status>("GET", "/api/status", undefined, fetcher);
export const login = (handle: string, setupCode?: string) =>
  request<{ url: string }>("POST", "/api/auth/login", { handle, setupCode });
export const logout = () => request("POST", "/api/auth/logout");
export const listDatasets = () => request<{ datasets: Dataset[] }>("GET", "/api/datasets");
export const listPublicDatasets = () =>
  request<{ datasets: PublicDataset[] }>("GET", "/api/public/datasets");
