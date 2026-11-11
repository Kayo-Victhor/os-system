import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dispatchedEvents: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { cookie: "" });
  vi.stubGlobal("window", {
    location: { origin: "http://localhost:5173", pathname: "/empresa/empresa-a/login" },
    setTimeout,
    clearTimeout,
    dispatchEvent: (event: Event) => { dispatchedEvents.push(event.type); },
  });
  dispatchedEvents.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function pendingUntilAborted(signal: AbortSignal | null | undefined) {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("cliente HTTP", () => {
  it.each(["register", "resend", "confirm"])("envia o slug nos contratos de cadastro: %s", async (action) => {
    window.location.pathname = "/empresa/empresa-a/registrar";
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ message: "Solicitação recebida" }));
    vi.stubGlobal("fetch", fetchMock);
    const auth = await import("./auth.ts");
    if (action === "register") await auth.registerCustomer({ name: "Cliente", email: "cliente@example.com", password: "senha-segura123" });
    else if (action === "resend") await auth.resendCustomerRegistration("cliente@example.com");
    else await auth.confirmCustomerRegistration("token-descartavel-de-teste");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/auth/customer/register"), expect.objectContaining({
      method: "POST", credentials: "include", headers: expect.objectContaining({ "x-tenant-slug": "empresa-a" }),
    }));
  });

  it.each(["internal", "customer"])("envia slug, cookies e CSRF no fluxo %s, inclusive no refresh", async (identity) => {
    document.cookie = "csrf_token=interno; customer_csrf_token=cliente";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { apiRequest, customerApiRequest } = await import("./client.ts");
    const call = identity === "internal" ? apiRequest : customerApiRequest;
    await expect(call("/service-orders", { method: "PATCH", body: { title: "Teste" } })).resolves.toEqual({ ok: true });
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.credentials).toBe("include");
      expect(init.headers).toMatchObject({ "x-tenant-slug": "empresa-a", "x-csrf-token": identity === "internal" ? "interno" : "cliente" });
    }
  });

  it("não usa resposta nem renova sessão quando a empresa muda durante uma requisição", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      window.location.pathname = "/empresa/empresa-b/login";
      return Response.json({ id: "identidade-da-empresa-a" });
    }));
    const { apiRequest } = await import("./client.ts");
    await expect(apiRequest("/auth/me")).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("não inventa slug nas rotas antigas", async () => {
    window.location.pathname = "/login";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ok: true })));
    const { apiRequest } = await import("./client.ts");
    await apiRequest("/auth/login", { method: "POST" });
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ headers: {} }));
  });

  it.each(["internal", "customer"])("descarta JSON recebido após mudar a empresa: %s", async (identity) => {
    const response = Response.json({ id: "identidade-da-empresa-a" });
    vi.spyOn(response, "json").mockImplementation(async () => {
      window.location.pathname = "/empresa/empresa-b/login";
      return { id: "identidade-da-empresa-a" };
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const { apiRequest, customerApiRequest } = await import("./client.ts");
    await expect((identity === "internal" ? apiRequest : customerApiRequest)("/auth/me")).rejects.toMatchObject({ status: 401 });
  });

  it("encerra uma leitura pendente para que a interface possa sair do loading", async () => {
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => (
      pendingUntilAborted(init?.signal)
    )));
    const { apiRequest } = await import("./client.ts");

    const request = apiRequest("/auth/me");
    const result = request.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(result).resolves.toMatchObject({ name: "TimeoutError" });
  });

  it("compartilha o refresh entre respostas 401 concorrentes", async () => {
    let releaseRefresh: ((response: Response) => void) | undefined;
    const refreshResponse = new Promise<Response>((resolve) => { releaseRefresh = resolve; });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) return refreshResponse;
      return Promise.resolve(new Response(null, { status: 401 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { apiRequest } = await import("./client.ts");

    const first = apiRequest("/service-orders");
    const second = apiRequest("/customers");
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/auth/refresh"))).toHaveLength(1);
    });
    releaseRefresh?.(new Response(null, { status: 401 }));
    await Promise.allSettled([first, second]);

    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/auth/refresh"))).toHaveLength(1);
    expect(dispatchedEvents).toEqual([
      "os-system:session-expired",
      "os-system:session-expired",
    ]);
  });

  it("limpa um refresh travado apó timeout e permite uma nova tentativa", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/auth/refresh")) return pendingUntilAborted(init?.signal);
      return Promise.resolve(new Response(null, { status: 401 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { apiRequest } = await import("./client.ts");

    const first = apiRequest("/service-orders");
    const firstResult = first.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(firstResult).resolves.toMatchObject({ status: 401 });

    const second = apiRequest("/service-orders");
    const secondResult = second.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(secondResult).resolves.toMatchObject({ status: 401 });
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/auth/refresh"))).toHaveLength(2);
  });
});
