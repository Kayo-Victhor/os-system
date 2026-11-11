import { tenantHeaders, tenantSlugFromPath } from "./tenant.ts";

const API_URL = import.meta.env.DEV
  ? (import.meta.env.VITE_API_URL ?? "http://localhost:3333")
  : "/api";
export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

function readCookie(name: string): string | null {
  const match = document.cookie
    .split("; ")
    .find((row) => row.startsWith(`${name}=`));

  return match ? decodeURIComponent(match.split("=").slice(1).join("=")) : null;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  query?: Record<string, string | undefined>;
  signal?: AbortSignal;
  tenantPath?: string;
}

const READ_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_REFRESH_TIMEOUT_MS = 30_000;

const refreshInFlight = new Map<string | null, Promise<boolean>>();
const customerRefreshInFlight = new Map<string | null, Promise<boolean>>();

function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
) {
  const controller = new AbortController();
  const externalSignal = init.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  const timeout = window.setTimeout(() => {
    controller.abort(new DOMException("Tempo limite da requisição excedido.", "TimeoutError"));
  }, timeoutMs);

  if (externalSignal?.aborted) {
    forwardAbort();
  } else {
    externalSignal?.addEventListener("abort", forwardAbort, { once: true });
  }

  return fetch(input, { ...init, signal: controller.signal }).finally(() => {
    window.clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", forwardAbort);
  });
}

async function attemptRefresh(tenantPath: string): Promise<boolean> {
  const slug = tenantSlugFromPath(tenantPath);
  if (!refreshInFlight.has(slug)) {
    const csrfToken = readCookie("csrf_token");
    const pending = fetchWithTimeout(`${API_URL}/auth/refresh`, {
      method: "POST",
      credentials: "include",
      headers: { ...tenantHeaders(tenantPath), ...(csrfToken ? { "x-csrf-token": csrfToken } : {}) },
    }, SESSION_REFRESH_TIMEOUT_MS)
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => {
        refreshInFlight.delete(slug);
      });
    refreshInFlight.set(slug, pending);
  }

  return refreshInFlight.get(slug) ?? false;
}

async function attemptCustomerRefresh(tenantPath: string): Promise<boolean> {
  const slug = tenantSlugFromPath(tenantPath);
  if (!customerRefreshInFlight.has(slug)) {
    const csrfToken = readCookie("customer_csrf_token");
    const pending = fetchWithTimeout(`${API_URL}/auth/customer/refresh`, {
      method: "POST",
      credentials: "include",
      headers: { ...tenantHeaders(tenantPath), ...(csrfToken ? { "x-csrf-token": csrfToken } : {}) },
    }, SESSION_REFRESH_TIMEOUT_MS)
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => {
        customerRefreshInFlight.delete(slug);
      });
    customerRefreshInFlight.set(slug, pending);
  }

  return customerRefreshInFlight.get(slug) ?? false;
}

function assertSameTenant(tenantPath: string) {
  if (tenantSlugFromPath(window.location.pathname) !== tenantSlugFromPath(tenantPath)) {
    throw new ApiError("O contexto da empresa mudou. Entre novamente.", 401);
  }
}

function buildUrl(
  path: string,
  query?: Record<string, string | undefined>,
) {
  const url = new URL(`${API_URL}${path}`, window.location.origin);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }
  }

  return url.toString();
}

async function rawRequest(
  path: string,
  options: RequestOptions,
  csrfCookieName = "csrf_token",
) {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = tenantHeaders(options.tenantPath);

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  if (method !== "GET") {
    const csrfToken = readCookie(csrfCookieName);
    if (csrfToken) {
      headers["x-csrf-token"] = csrfToken;
    }
  }

  const request = {
    method,
    credentials: "include",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  } satisfies RequestInit;

  return method === "GET"
    ? fetchWithTimeout(buildUrl(path, options.query), request, READ_REQUEST_TIMEOUT_MS)
    : fetch(buildUrl(path, options.query), request);
}

async function parseResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let body: { error?: string; details?: unknown } = {};
    try {
      body = await res.json();
    } catch {
      // A proxy or network layer may return a non-JSON error page.
    }
    throw new ApiError(
      body.error ?? "Ocorreu um erro inesperado. Tente novamente.",
      res.status,
      body.details,
    );
  }

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * Every authenticated request goes through here. On a 401 (expired access
 * token) it transparently tries POST /auth/refresh once and retries the
 * original request — the user never sees a loading flicker or has to log
 * in again mid-session just because 15 minutes passed. If the refresh
 * itself fails (refresh token expired/revoked too), the 401 propagates and
 * AuthContext handles sending them to the login screen.
 */
export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const tenantPath = window.location.pathname;
  options = { ...options, tenantPath };
  let res = await rawRequest(path, options);
  assertSameTenant(tenantPath);

  if (
    res.status === 401 &&
    path !== "/auth/login" &&
    path !== "/auth/refresh"
  ) {
    const refreshed = await attemptRefresh(tenantPath);
    assertSameTenant(tenantPath);

    if (refreshed) {
      res = await rawRequest(path, options);
    }
  }

  // The refresh attempt above is the last chance to recover an expired
  // cookie session. Tell the UI once it has definitively failed so guards
  // can return the person to the login screen instead of leaving an
  // authenticated-looking page with a generic request error.
  assertSameTenant(tenantPath);
  if (res.status === 401 && path !== "/auth/login" && path !== "/auth/refresh") {
    window.dispatchEvent(new Event("os-system:session-expired"));
  }

  const result = await parseResponse<T>(res);
  assertSameTenant(tenantPath);
  return result;
}

const CUSTOMER_PUBLIC_PATHS = new Set([
  "/auth/customer/login",
  "/auth/customer/refresh",
  "/auth/customer/forgot-password",
  "/auth/customer/reset-password",
  "/auth/customer/register",
  "/auth/customer/register/resend",
  "/auth/customer/register/confirm",
]);

export async function customerApiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const tenantPath = window.location.pathname;
  options = { ...options, tenantPath };
  let res = await rawRequest(path, options, "customer_csrf_token");
  assertSameTenant(tenantPath);
  const canRefresh = !CUSTOMER_PUBLIC_PATHS.has(path);

  if (res.status === 401 && canRefresh) {
    const refreshed = await attemptCustomerRefresh(tenantPath);
    assertSameTenant(tenantPath);
    if (refreshed) {
      res = await rawRequest(path, options, "customer_csrf_token");
    }
  }

  assertSameTenant(tenantPath);
  if (res.status === 401 && canRefresh) {
    window.dispatchEvent(new Event("os-system:customer-session-expired"));
  }

  const result = await parseResponse<T>(res);
  assertSameTenant(tenantPath);
  return result;
}
