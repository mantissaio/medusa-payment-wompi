import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { WompiClient, WompiClientError } from "../wompi-client";

/**
 * Adversarial tests for the HTTP client: hostile identifiers, hostile or broken
 * responses from the network, and secrets leaking through errors.
 */

const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;

beforeEach(() => {
  (global as any).fetch = mockFetch;
  jest.resetAllMocks();
});

afterEach(() => {
  delete (global as any).fetch;
});

const CLIENT_SECRET = "super-secret-client-secret";
const TOKEN = "tok_live_abcdef123456";

const buildClient = () =>
  new WompiClient({ clientId: "test-id", clientSecret: CLIENT_SECRET, apiSecret: "test-api-secret" });

const authResponse = (body: unknown = { access_token: TOKEN, expires_in: 3600, token_type: "Bearer" }) =>
  new Response(JSON.stringify(body), { status: 200 });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** URL of the n-th fetch call (0 is the token request). */
const urlOf = (n: number) => String(mockFetch.mock.calls[n][0]);

describe("adversarial: path injection through identifiers", () => {
  const hostile = ["1/desactivar", "../Aplicativo", "1?Activo=true", "1#frag", "..%2FAplicativo", "a b", "1\n2"];

  const calls: [string, (c: WompiClient, id: any) => Promise<unknown>][] = [
    ["getPaymentLink", (c, id) => c.getPaymentLink(id)],
    ["updatePaymentLink", (c, id) => c.updatePaymentLink(id, { identificadorEnlaceComercio: "x", nombreProducto: "x" })],
    ["deactivatePaymentLink", (c, id) => c.deactivatePaymentLink(id)],
    ["activatePaymentLink", (c, id) => c.activatePaymentLink(id)],
    ["getTransaction", (c, id) => c.getTransaction(id)],
    ["deleteTokenizedCard", (c, id) => c.deleteTokenizedCard(id)],
    ["getRecurringLink", (c, id) => c.getRecurringLink(id)],
    ["updateRecurringLink", (c, id) => c.updateRecurringLink(id, { nombre: "x", monto: 1 })],
    ["deactivateRecurringLink", (c, id) => c.deactivateRecurringLink(id)],
    ["getRecurringLinkSubscriptions", (c, id) => c.getRecurringLinkSubscriptions(id)],
  ];

  it.each(calls)("%s cannot be steered to another endpoint", async (_name, call) => {
    for (const id of hostile) {
      jest.resetAllMocks();
      mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(json({}));

      await call(buildClient(), id).catch(() => undefined);

      // Either the call was refused before reaching the network, or the id was encoded as one path segment.
      if (mockFetch.mock.calls.length > 1) {
        const url = new URL(urlOf(1));
        expect(url.origin).toBe("https://api.wompi.sv");
        expect(url.search).toBe("");
        expect(url.hash).toBe("");
        expect(url.pathname).not.toContain("..");
        expect(url.pathname.split("/").filter(Boolean).length).toBeLessThanOrEqual(3);
        expect(url.pathname).not.toMatch(/Aplicativo/);
        expect(decodeURIComponent(url.pathname)).toContain(String(id));
      }
    }
  });

  it("list filters are sent as query parameters, not concatenated", async () => {
    mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(json({ resultado: [] }));

    await buildClient().listPaymentLinks({ Nombre: "x&Activo=false#y", IdAplicativo: "a/../b" });

    const url = new URL(urlOf(1));
    expect(url.pathname).toBe("/EnlacePago");
    expect(url.searchParams.get("Nombre")).toBe("x&Activo=false#y");
    expect(url.searchParams.get("Activo")).toBeNull();
    expect(url.hash).toBe("");
  });
});

describe("adversarial: hostile or broken responses", () => {
  it.each([
    ["an HTML page", "<html><body>Gateway error</body></html>"],
    ["truncated JSON", '{"idEnlace": 1, "transaccionCompra": {"esAprobada": tr'],
    ["plain text", "OK"],
  ])("a 200 with %s raises WompiClientError, not SyntaxError", async (_name, body) => {
    mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(new Response(body, { status: 200 }));

    const error = await buildClient()
      .getPaymentLink(1)
      .catch((e) => e);

    expect(error).toBeInstanceOf(WompiClientError);
  });

  it.each([
    ["no access_token", { expires_in: 3600 }],
    ["empty access_token", { access_token: "", expires_in: 3600 }],
    ["non-string access_token", { access_token: { a: 1 }, expires_in: 3600 }],
    ["null body", null],
    ["an array", []],
  ])("refuses a token response with %s and never sends 'Bearer undefined'", async (_name, body) => {
    mockFetch.mockResolvedValueOnce(authResponse(body)).mockResolvedValue(json({}));

    await expect(buildClient().getBusinessInfo()).rejects.toThrow(WompiClientError);

    for (const call of mockFetch.mock.calls.slice(1)) {
      const headers = (call[1]?.headers ?? {}) as Record<string, string>;
      expect(headers.authorization).not.toMatch(/undefined|null|\[object/);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", undefined],
    ["NaN", "soon"],
    ["negative", -1],
    ["zero", 0],
    ["Infinity", 1e999],
  ])("an expires_in that is %s never produces a token cached forever", async (_name, expires_in) => {
    mockFetch.mockImplementation(async (url) =>
      String(url).includes("connect/token")
        ? new Response(`{"access_token":"${TOKEN}","expires_in":${JSON.stringify(expires_in) ?? "null"}}`, {
            status: 200,
          })
        : json({})
    );

    const client = buildClient();
    await client.getBusinessInfo();
    await client.getBusinessInfo();

    const tokenRequests = mockFetch.mock.calls.filter((c) => String(c[0]).includes("connect/token")).length;
    expect(tokenRequests).toBe(2);
  });

  it("an error body of the wrong shape does not crash error handling", async () => {
    for (const body of ['{"mensajes":"not-an-array"}', '{"mensajes":{"a":1}}', "null", "[]", '"text"', ""]) {
      jest.resetAllMocks();
      mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(new Response(body, { status: 400 }));

      const error = await buildClient()
        .getPaymentLink(1)
        .catch((e) => e);

      expect(error).toBeInstanceOf(WompiClientError);
      expect(error.status).toBe(400);
    }
  });

  it("network failures surface as errors, never as an empty success", async () => {
    mockFetch.mockResolvedValueOnce(authResponse()).mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(buildClient().getPaymentLink(1)).rejects.toThrow();
  });

  it("every request carries an abort signal so a stalled Wompi cannot hang checkout", async () => {
    mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(json({}));

    await buildClient().getPaymentLink(1);

    for (const call of mockFetch.mock.calls) {
      expect(call[1]?.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe("adversarial: secrets in errors", () => {
  it("does not leak the client secret or the bearer token through error messages", async () => {
    // Token endpoint echoes the request back, as some gateways do.
    mockFetch.mockResolvedValueOnce(
      new Response(`invalid_client: client_secret=${CLIENT_SECRET}`, { status: 401 })
    );
    const authError = await buildClient()
      .getBusinessInfo()
      .catch((e) => e);
    expect(String(authError.message)).not.toContain(CLIENT_SECRET);

    jest.resetAllMocks();
    mockFetch
      .mockResolvedValueOnce(authResponse())
      .mockResolvedValueOnce(new Response(`bad token Bearer ${TOKEN}`, { status: 401 }));
    const apiError = await buildClient()
      .getPaymentLink(1)
      .catch((e) => e);

    expect(String(apiError.message)).not.toContain(TOKEN);
    expect(JSON.stringify(apiError)).not.toContain(TOKEN);
    expect(JSON.stringify(apiError)).not.toContain(CLIENT_SECRET);
  });

  it("sends credentials only to the Wompi hosts", async () => {
    mockFetch.mockResolvedValueOnce(authResponse()).mockResolvedValueOnce(json({}));
    await buildClient().getPaymentLink(1);

    expect(new URL(urlOf(0)).origin).toBe("https://id.wompi.sv");
    expect(new URL(urlOf(1)).origin).toBe("https://api.wompi.sv");
    expect(String(mockFetch.mock.calls[1][1]?.body ?? "")).not.toContain(CLIENT_SECRET);
  });
});
