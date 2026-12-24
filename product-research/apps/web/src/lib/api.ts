export const API_PREFIX = "/api/product-research";
export const LOGIN_PATH = "/product-research/login";

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

interface ApiFetchOptions extends RequestInit {
  skipAuthRedirect?: boolean;
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.detail === "string" && obj.detail.trim()) {
      return obj.detail.trim();
    }
    if (Array.isArray(obj.detail) && obj.detail.length > 0) {
      const first = obj.detail[0] as Record<string, unknown> | undefined;
      if (first && typeof first.msg === "string") {
        return first.msg;
      }
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.error.trim();
    }
  }
  return fallback;
}

export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const { skipAuthRedirect = false, headers, ...rest } = options;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${API_PREFIX}${normalizedPath}`;

  const mergedHeaders = new Headers(headers);
  if (rest.body !== undefined && !mergedHeaders.has("Content-Type")) {
    mergedHeaders.set("Content-Type", "application/json");
  }
  if (!mergedHeaders.has("Accept")) {
    mergedHeaders.set("Accept", "application/json");
  }

  const response = await fetch(url, {
    ...rest,
    headers: mergedHeaders,
    credentials: "include",
    cache: "no-store",
  });

  if (response.status === 401 && !skipAuthRedirect) {
    if (typeof window !== "undefined") {
      window.location.assign(LOGIN_PATH);
    }
    throw new ApiError("Authentication required", 401);
  }

  const contentType = response.headers.get("content-type") ?? "";
  let payload: unknown = null;
  if (contentType.includes("application/json")) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  } else {
    try {
      const text = await response.text();
      payload = text ? { detail: text } : null;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const message = extractErrorMessage(
      payload,
      `Request failed (${response.status})`,
    );
    throw new ApiError(message, response.status, payload);
  }

  return payload as T;
}
