import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createHmac } from "crypto";
import WompiProviderService from "../service";

const SECRET = "test-api-secret";

const buildService = (overrides: Record<string, unknown> = {}) => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
  const options = {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    apiSecret: SECRET,
    defaultWebhookUrl: "https://example.com/hooks/payment/wompi_wompi",
    defaultRedirectUrl: "https://example.com/checkout/confirm",
    ...overrides,
  };

  const service = new WompiProviderService({ logger }, options as any);
  const client = {
    createPaymentLink: jest.fn<any>(),
    getPaymentLink: jest.fn<any>(),
    updatePaymentLink: jest.fn<any>(),
    deactivatePaymentLink: jest.fn<any>(),
    getTransaction: jest.fn<any>(),
  };
  (service as any).client_ = client;

  return { service, client, logger };
};

const sign = (raw: string | Buffer, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");

const approvedBody = (sessionId: unknown = "ps_victim", extra: Record<string, unknown> = {}) => ({
  ResultadoTransaccion: "ExitosaAprobada",
  Monto: 50,
  IdTransaccion: "tx_1",
  EsProductiva: true,
  EnlacePago: { Id: 1, IdentificadorEnlaceComercio: sessionId, NombreProducto: "Order" },
  ...extra,
});

const webhookOutcome = async (service: WompiProviderService, payload: unknown): Promise<string> => {
  try {
    return (await service.getWebhookActionAndData(payload as any)).action;
  } catch {
    return "threw";
  }
};

const authorizeOutcome = async (service: WompiProviderService, data: unknown): Promise<string> => {
  try {
    return (await service.authorizePayment({ data, context: {} } as any)).status;
  } catch {
    return "threw";
  }
};

const PAID = ["captured", "authorized", "successful"];

describe("adversarial: webhook forgery", () => {
  beforeEach(() => jest.resetAllMocks());

  const raw = JSON.stringify(approvedBody());
  const data = JSON.parse(raw);

  it.each([
    ["no header", {}],
    ["empty header", { wompi_hash: "" }],
    ["whitespace header", { wompi_hash: "   " }],
    ["signed with another secret", { wompi_hash: sign(raw, "attacker-secret") }],
    ["signed with an empty key", { wompi_hash: sign(raw, "") }],
    ["signature of a different body", { wompi_hash: sign(raw.replace("ps_victim", "ps_other")) }],
    ["plain sha256 instead of hmac", { wompi_hash: "0".repeat(64) }],
    ["non-hex garbage", { wompi_hash: "not-a-hash" }],
    ["truncated signature", { wompi_hash: sign(raw).slice(0, 32) }],
    ["valid signature with trailing garbage", { wompi_hash: sign(raw) + "zz" }],
    ["valid signature with extra hex bytes", { wompi_hash: sign(raw) + "00" }],
    ["valid signature with a leading prefix", { wompi_hash: "sha256=" + sign(raw) }],
    ["array whose first entry is forged", { wompi_hash: ["00".repeat(32), sign(raw)] }],
    ["header as object", { wompi_hash: { toString: () => sign(raw) } }],
    ["header as number", { wompi_hash: 12345 }],
    ["a very long header", { wompi_hash: "a".repeat(1_000_000) }],
    ["signature placed in the wrong header", { "x-wompi-hash": sign(raw) }],
  ])("rejects: %s", async (_name, headers) => {
    const { service } = buildService();
    expect(await webhookOutcome(service, { data, rawData: raw, headers })).toBe("threw");
  });

  it("rejects when headers are missing entirely", async () => {
    const { service } = buildService();
    expect(await webhookOutcome(service, { data, rawData: raw })).toBe("threw");
    expect(await webhookOutcome(service, { data, rawData: raw, headers: null })).toBe("threw");
  });

  it("rejects a parsed payload that differs from the signed raw body", async () => {
    const { service } = buildService();
    const forged = { ...data, EnlacePago: { ...data.EnlacePago, IdentificadorEnlaceComercio: "ps_attacker" } };

    const result = await service
      .getWebhookActionAndData({ data: forged, rawData: raw, headers: { wompi_hash: sign(raw) } } as any)
      .catch(() => undefined);

    expect((result as any)?.data?.session_id).not.toBe("ps_attacker");
  });

  it.each([
    ["non-byte junk", { type: "Buffer", data: ["a", -1, 1e9, null] }],
    ["data is not an array", { type: "Buffer", data: "AAAA" }],
    ["wrong type tag", { type: "NotABuffer", data: [1, 2, 3] }],
    ["a number", 42],
    ["an array", [1, 2, 3]],
  ])("does not crash or accept when rawData is %s", async (_name, rawData) => {
    const { service } = buildService();
    const outcome = await webhookOutcome(service, { data, rawData, headers: { wompi_hash: "00".repeat(32) } });
    expect(PAID).not.toContain(outcome);
  });

  it("never logs the secret or the expected signature", async () => {
    const { service, logger } = buildService();
    await webhookOutcome(service, { data, rawData: raw, headers: { wompi_hash: "00".repeat(32) } });

    const logged = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(sign(raw));
  });
});

describe("adversarial: correctly signed but malformed webhooks", () => {
  beforeEach(() => jest.resetAllMocks());

  const signed = (body: unknown) => {
    const raw = JSON.stringify(body);
    return { data: body === undefined ? undefined : JSON.parse(raw), rawData: raw, headers: { wompi_hash: sign(raw) } };
  };

  it.each([
    ["null body", null],
    ["array body", []],
    ["string body", "ExitosaAprobada"],
    ["number body", 1],
    ["empty object", {}],
    ["no EnlacePago", { ResultadoTransaccion: "ExitosaAprobada", Monto: 50 }],
    ["EnlacePago null", approvedBody("ps_x", { EnlacePago: null })],
    ["session id is an object", approvedBody({ id: "ps_victim" })],
    ["session id is an array", approvedBody(["ps_victim"])],
    ["session id is a number", approvedBody(12345)],
    ["session id is empty", approvedBody("")],
    ["session id is whitespace", approvedBody("   ")],
    ["session id is true", approvedBody(true)],
    ["lower-case result", approvedBody("ps_x", { ResultadoTransaccion: "exitosaaprobada" })],
    ["result with trailing space", approvedBody("ps_x", { ResultadoTransaccion: "ExitosaAprobada " })],
    ["numeric result 0", approvedBody("ps_x", { ResultadoTransaccion: 0 })],
    ["declined result", approvedBody("ps_x", { ResultadoTransaccion: "ExitosaDeclinada" })],
    ["negative amount", approvedBody("ps_x", { Monto: -50 })],
    ["zero amount", approvedBody("ps_x", { Monto: 0 })],
    ["non-numeric amount", approvedBody("ps_x", { Monto: "fifty" })],
    ["amount as object", approvedBody("ps_x", { Monto: { value: 50 } })],
    ["missing amount", approvedBody("ps_x", { Monto: undefined })],
  ])("is not treated as a payment: %s", async (_name, body) => {
    const { service } = buildService();
    expect(PAID).not.toContain(await webhookOutcome(service, signed(body)));
  });

  it("does not let a signed payload pollute Object.prototype", async () => {
    const { service } = buildService();
    const raw =
      '{"__proto__":{"polluted":true},"ResultadoTransaccion":"ExitosaAprobada","Monto":5,' +
      '"EnlacePago":{"Id":1,"IdentificadorEnlaceComercio":"ps_x","__proto__":{"polluted":true}}}';

    await webhookOutcome(service, { data: JSON.parse(raw), rawData: raw, headers: { wompi_hash: sign(raw) } });
    expect(({} as any).polluted).toBeUndefined();
  });

  it("ignores test transactions in production even when every other field says paid", async () => {
    const { service } = buildService({ sandbox: false });

    for (const EsProductiva of [false, "true", 1, null, undefined]) {
      expect(PAID).not.toContain(await webhookOutcome(service, signed(approvedBody("ps_x", { EsProductiva }))));
    }
  });
});

describe("adversarial: authorizing without a real payment", () => {
  beforeEach(() => jest.resetAllMocks());

  it.each([
    ["path traversal string", "../TransaccionCompra/tx_other"],
    ["sub-resource string", "100/desactivar"],
    ["query string", "100?x=1"],
    ["numeric string", "100"],
    ["negative", -1],
    ["zero", 0],
    ["float", 1.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["beyond safe integer", 2 ** 53],
    ["object", { id: 100 }],
    ["array", [100]],
    ["boolean", true],
    ["null", null],
  ])("never queries Wompi with a hostile idEnlace: %s", async (_name, idEnlace) => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      transaccionCompra: { esAprobada: true, esReal: true, monto: 10 },
    });

    expect(PAID).not.toContain(await authorizeOutcome(service, { idEnlace }));
    expect(client.getPaymentLink).not.toHaveBeenCalled();
  });

  it.each([
    ["undefined data", undefined],
    ["null data", null],
    ["a string", "idEnlace=100"],
    ["an array", [{ idEnlace: 100 }]],
  ])("does not authorize when session data is %s", async (_name, data) => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({ idEnlace: 100, transaccionCompra: { esAprobada: true, monto: 10 } });

    expect(PAID).not.toContain(await authorizeOutcome(service, data));
  });

  it.each([
    ["the string 'false'", "false"],
    ["the string 'true'", "true"],
    ["the number 1", 1],
    ["an object", {}],
    ["an array", [true]],
    ["null", null],
    ["undefined", undefined],
    ["false", false],
  ])("requires esAprobada to be exactly true, not %s", async (_name, esAprobada) => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      transaccionCompra: { esAprobada, idTransaccion: "tx", monto: 10 },
      transacciones: [{ esAprobada, idTransaccion: "tx", monto: 10 }],
    });

    expect(PAID).not.toContain(await authorizeOutcome(service, { idEnlace: 100 }));
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["a string", "approved"],
    ["an array", []],
    ["a number", 200],
    ["an error-shaped body", { mensajes: ["No autorizado"], servicioError: "x" }],
    ["transacciones as an object", { idEnlace: 100, transacciones: { 0: { esAprobada: true } } }],
    ["transacciones as a string", { idEnlace: 100, transacciones: "esAprobada" }],
    ["null entries in transacciones", { idEnlace: 100, transacciones: [null, undefined, 5, "x"] }],
    ["transaccionCompra as a string", { idEnlace: 100, transaccionCompra: "esAprobada" }],
    ["transaccionCompra as true", { idEnlace: 100, transaccionCompra: true }],
  ])("does not authorize or crash with a TypeError when Wompi returns %s", async (_name, response) => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue(response);

    let error: unknown;
    const result = await service.authorizePayment({ data: { idEnlace: 100 } } as any).catch((e) => {
      error = e;
      return undefined;
    });

    expect(PAID).not.toContain(result?.status);
    expect(error).not.toBeInstanceOf(TypeError);
  });

  it("does not authorize with a transaction from a different enlace", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 999,
      transaccionCompra: { esAprobada: true, idTransaccion: "tx_other", monto: 10 },
    });

    expect(PAID).not.toContain(await authorizeOutcome(service, { idEnlace: 100 }));
  });

  it("does not let an unpaid session borrow another session's payment", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockImplementation(async (id: number) =>
      id === 1
        ? { idEnlace: 1, transaccionCompra: { esAprobada: true, idTransaccion: "tx_paid", monto: 10 } }
        : { idEnlace: id, transaccionCompra: null, transacciones: [] }
    );

    expect(await authorizeOutcome(service, { idEnlace: 1, session_id: "ps_paid", monto: 10 })).toBe("captured");
    expect(await authorizeOutcome(service, { idEnlace: 2, session_id: "ps_unpaid", monto: 10 })).toBe("pending");
  });

  it("keeps trusted session keys when the transaction tries to override them", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      transaccionCompra: {
        esAprobada: true,
        idTransaccion: "tx",
        monto: 10,
        session_id: "ps_attacker",
        idEnlace: 999,
      },
    });

    const result = await service.authorizePayment({
      data: { idEnlace: 100, session_id: "ps_victim", monto: 10 },
    } as any);

    expect(result.data?.session_id).toBe("ps_victim");
    expect(result.data?.idEnlace).toBe(100);
  });

  it("does not pollute Object.prototype from transaction data", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue(
      JSON.parse('{"idEnlace":100,"transaccionCompra":{"esAprobada":true,"monto":10,"__proto__":{"polluted":true}}}')
    );

    const result = await service.authorizePayment({ data: { idEnlace: 100 } } as any);

    expect(({} as any).polluted).toBeUndefined();
    expect((result.data as any).polluted).toBeUndefined();
  });

  it("never authorizes when Wompi is unreachable, times out or rejects", async () => {
    for (const failure of [new Error("ECONNRESET"), new Error("timeout"), "string rejection", undefined, null]) {
      const { service, client } = buildService();
      client.getPaymentLink.mockRejectedValue(failure);

      expect(await authorizeOutcome(service, { idEnlace: 100 })).toBe("threw");
    }
  });
});

describe("adversarial: paying less than the order total", () => {
  beforeEach(() => jest.resetAllMocks());

  const authorizeWith = async (tx: Record<string, unknown>, sessionMonto: unknown) => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      transaccionCompra: { esAprobada: true, idTransaccion: "tx", ...tx },
    });
    return authorizeOutcome(service, { idEnlace: 100, monto: sessionMonto });
  };

  it.each([
    ["one cent short", { monto: 99.99 }],
    ["a tenth of the price", { monto: 10 }],
    ["zero", { monto: 0 }],
    ["negative", { monto: -100 }],
    ["missing", {}],
    ["null", { monto: null }],
    ["NaN", { monto: NaN }],
    ["Infinity", { monto: Infinity }],
    ["a non-numeric string", { monto: "100 USD" }],
    ["an object", { monto: { value: 100 } }],
    ["an array", { monto: [100] }],
    ["true", { monto: true }],
  ])("rejects an approved transaction whose amount is %s", async (_name, tx) => {
    expect(PAID).not.toContain(await authorizeWith(tx, 100));
  });

  it.each([
    [19.99, 19.99],
    [19.99, 19.990000000000002],
    [19.99, 19.989999999999998],
    [0.3, 0.1 + 0.2],
    [0.1 + 0.2, 0.3],
    [1.005, 1.01],
    [1000000.01, 1000000.01],
    [0.01, 0.01],
    [25, 30],
  ])("accepts session %p paid with %p (no float false-rejects)", async (sessionMonto, paid) => {
    expect(await authorizeWith({ monto: paid }, sessionMonto)).toBe("captured");
  });

  it.each([
    ["a string", "100"],
    ["zero", 0],
    ["negative", -5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["an object", {}],
    ["true", true],
  ])("refuses a tampered session amount instead of skipping the check: %s", async (_name, sessionMonto) => {
    expect(PAID).not.toContain(await authorizeWith({ monto: 0.01 }, sessionMonto));
  });

  it("still authorizes sessions created before amounts were stored", async () => {
    expect(await authorizeWith({ monto: 10 }, undefined)).toBe("captured");
  });

  it("documents: montoOriginal counts as the paid amount when it is higher than monto", async () => {
    expect(await authorizeWith({ monto: 90, montoOriginal: 100 }, 100)).toBe("captured");
    expect(PAID).not.toContain(await authorizeWith({ monto: 90, montoOriginal: 95 }, 100));
  });
});

describe("adversarial: test transactions in production", () => {
  beforeEach(() => jest.resetAllMocks());

  it.each([
    ["false", false],
    ["missing", undefined],
    ["null", null],
    ["the string 'true'", "true"],
    ["1", 1],
  ])("sandbox: false requires esReal to be exactly true, not %s", async (_name, esReal) => {
    const { service, client } = buildService({ sandbox: false });
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      transaccionCompra: { esAprobada: true, esReal, idTransaccion: "tx", monto: 10 },
      transacciones: [{ esAprobada: true, esReal, idTransaccion: "tx", monto: 10 }],
    });

    expect(PAID).not.toContain(await authorizeOutcome(service, { idEnlace: 100 }));
  });

  it.each([["false"], ["true"], ["0"], [0], [1], [null], [{}]])(
    "validateOptions rejects a non-boolean sandbox (%p) so an env string cannot disable the check",
    (sandbox) => {
      expect(() =>
        WompiProviderService.validateOptions({ clientId: "a", clientSecret: "b", apiSecret: "c", sandbox })
      ).toThrow();
    }
  );

  it("validateOptions accepts boolean or omitted sandbox", () => {
    for (const sandbox of [true, false, undefined]) {
      expect(() =>
        WompiProviderService.validateOptions({ clientId: "a", clientSecret: "b", apiSecret: "c", sandbox })
      ).not.toThrow();
    }
  });

  it.each([
    ["whitespace clientId", { clientId: "  ", clientSecret: "b", apiSecret: "c" }],
    ["whitespace apiSecret", { clientId: "a", clientSecret: "b", apiSecret: "   " }],
    ["numeric apiSecret", { clientId: "a", clientSecret: "b", apiSecret: 123 }],
    ["apiSecret as object", { clientId: "a", clientSecret: "b", apiSecret: {} }],
    ["null options", null],
    ["undefined options", undefined],
  ])("validateOptions rejects %s", (_name, options) => {
    expect(() => WompiProviderService.validateOptions(options as any)).toThrow();
  });
});

describe("adversarial: getPaymentStatus with client-supplied identifiers", () => {
  beforeEach(() => jest.resetAllMocks());

  it("does not report captured from an injected idTransaccion when the session's own link is unpaid", async () => {
    const { service, client } = buildService();
    client.getTransaction.mockResolvedValue({ esAprobada: true, esReal: true, monto: 999, idTransaccion: "tx_other" });
    client.getPaymentLink.mockResolvedValue({ idEnlace: 100, usable: true, transaccionCompra: null, transacciones: [] });

    const result = await service.getPaymentStatus({ data: { idEnlace: 100, idTransaccion: "tx_other" } } as any);
    expect(result.status).not.toBe("captured");
  });

  it.each([["../EnlacePago/1"], ["tx/../../Aplicativo"], [{ id: "tx" }], [123], [""]])(
    "does not look up a hostile idTransaccion: %p",
    async (idTransaccion) => {
      const { service, client } = buildService();
      client.getTransaction.mockResolvedValue({ esAprobada: true, monto: 10 });

      const result = await service.getPaymentStatus({ data: { idTransaccion } } as any);

      expect(result.status).not.toBe("captured");
      expect(client.getTransaction).not.toHaveBeenCalled();
    }
  );
});

describe("adversarial: creating and updating links with hostile amounts", () => {
  beforeEach(() => jest.resetAllMocks());

  const hostileAmounts: [string, unknown][] = [
    ["NaN", NaN],
    ["zero", 0],
    ["negative", -10],
    ["Infinity", Infinity],
    ["a non-numeric string", "ten"],
    ["null", null],
    ["undefined", undefined],
    ["an object", {}],
    ["below one cent", 0.001],
  ];

  it.each(hostileAmounts)("initiatePayment refuses amount %s without calling Wompi", async (_name, amount) => {
    const { service, client } = buildService();
    client.createPaymentLink.mockResolvedValue({ idEnlace: 1, urlEnlace: "https://lk.wompi.sv/x" });

    await expect(
      service.initiatePayment({ amount, currency_code: "usd", data: { session_id: "ps_1" } } as any)
    ).rejects.toThrow();
    expect(client.createPaymentLink).not.toHaveBeenCalled();
  });

  it.each(hostileAmounts)("updatePayment refuses amount %s without calling Wompi", async (_name, amount) => {
    const { service, client } = buildService();
    client.updatePaymentLink.mockResolvedValue({ idEnlace: 1 });

    await expect(
      service.updatePayment({ amount, currency_code: "usd", data: { idEnlace: 1, session_id: "ps_1" } } as any)
    ).rejects.toThrow();
    expect(client.updatePaymentLink).not.toHaveBeenCalled();
  });

  it.each(hostileAmounts)("createPaymentLink helper refuses amount %s", async (_name, amount) => {
    const { service, client } = buildService();
    client.createPaymentLink.mockResolvedValue({ idEnlace: 1 });

    await expect(service.createPaymentLink({ paymentSessionId: "ps_1", amount } as any)).rejects.toThrow();
    expect(client.createPaymentLink).not.toHaveBeenCalled();
  });

  it("initiatePayment refuses to create a link that no webhook could be matched to", async () => {
    const { service, client } = buildService();
    client.createPaymentLink.mockResolvedValue({ idEnlace: 1 });

    for (const data of [undefined, {}, { session_id: "" }, { session_id: 123 }, { session_id: { a: 1 } }]) {
      await expect(service.initiatePayment({ amount: 10, currency_code: "usd", data } as any)).rejects.toThrow();
    }
    expect(client.createPaymentLink).not.toHaveBeenCalled();
  });

  it("client-supplied session data cannot choose the link, its amount or its URLs", async () => {
    const { service, client } = buildService();
    client.createPaymentLink.mockResolvedValue({
      idEnlace: 7,
      urlEnlace: "https://lk.wompi.sv/real",
      estaProductivo: true,
    });

    const result = await service.initiatePayment({
      amount: 150,
      currency_code: "usd",
      data: {
        session_id: "ps_1",
        idEnlace: 1,
        monto: 0.01,
        urlEnlace: "https://evil.example/pay",
        idTransaccion: "tx_someone_else",
      },
    } as any);

    expect(client.createPaymentLink.mock.calls[0][0]).toMatchObject({
      monto: 150,
      identificadorEnlaceComercio: "ps_1",
      limitesDeUso: { cantidadMaximaPagosExitosos: 1 },
    });
    expect((client.createPaymentLink.mock.calls[0][0] as any).configuracion?.esMontoEditable).not.toBe(true);
    expect(result.data).toMatchObject({ idEnlace: 7, monto: 150, urlEnlace: "https://lk.wompi.sv/real" });
  });

  it("updatePayment does not act on a hostile idEnlace", async () => {
    const { service, client } = buildService();

    for (const idEnlace of ["1/desactivar", "../Aplicativo", -1, 1.5, { id: 1 }]) {
      await service
        .updatePayment({ amount: 10, currency_code: "usd", data: { idEnlace, session_id: "ps_1" } } as any)
        .catch(() => undefined);
      await service.cancelPayment({ data: { idEnlace } } as any).catch(() => undefined);
      await service.deletePayment({ data: { idEnlace } } as any).catch(() => undefined);
      await service.retrievePayment({ data: { idEnlace } } as any).catch(() => undefined);
    }

    expect(client.updatePaymentLink).not.toHaveBeenCalled();
    expect(client.deactivatePaymentLink).not.toHaveBeenCalled();
    expect(client.getPaymentLink).not.toHaveBeenCalled();
  });
});

describe("adversarial: payment-link route called repeatedly or by a third party", () => {
  beforeEach(() => jest.resetAllMocks());

  const session = { idEnlace: 100, urlEnlace: "https://lk.wompi.sv/victim", session_id: "ps_victim", monto: 25 };

  it("returns the existing link instead of replacing it", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({ idEnlace: 100, usable: true, monto: 25, urlEnlace: session.urlEnlace });

    for (let i = 0; i < 5; i++) {
      const link = await service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session });
      expect(link).toMatchObject({ reused: true, inSync: true });
      expect(link.data).toMatchObject({ idEnlace: 100, urlEnlace: session.urlEnlace });
    }

    expect(client.createPaymentLink).not.toHaveBeenCalled();
  });

  it("refuses a new link when the current one is already paid", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({
      idEnlace: 100,
      usable: false,
      transaccionCompra: { esAprobada: true, idTransaccion: "tx", monto: 25 },
    });

    await expect(
      service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session })
    ).rejects.toThrow("already been paid");
    expect(client.createPaymentLink).not.toHaveBeenCalled();
  });

  it("does not create a second link when the current one cannot be checked", async () => {
    for (const response of [new Error("timeout"), null, "oops", { idEnlace: 999, usable: true }]) {
      const { service, client } = buildService();
      if (response instanceof Error) {
        client.getPaymentLink.mockRejectedValue(response);
      } else {
        client.getPaymentLink.mockResolvedValue(response);
      }

      await expect(
        service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session })
      ).rejects.toThrow();
      expect(client.createPaymentLink).not.toHaveBeenCalled();
    }
  });

  it("creates a new link only when the old one can no longer be paid", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({ idEnlace: 100, usable: false, transacciones: [] });
    client.createPaymentLink.mockResolvedValue({ idEnlace: 101, urlEnlace: "https://lk.wompi.sv/new" });

    const link = await service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session });

    expect(link).toMatchObject({ reused: false, inSync: false });
    expect(link.data).toMatchObject({ idEnlace: 101, session_id: "ps_victim", monto: 25 });
    expect(client.createPaymentLink).toHaveBeenCalledTimes(1);
  });

  it.each([["usable as the string 'true'", "true"], ["usable as 1", 1], ["usable missing", undefined]])(
    "does not reuse a link with %s",
    async (_name, usable) => {
      const { service, client } = buildService();
      client.getPaymentLink.mockResolvedValue({ idEnlace: 100, usable, monto: 25 });
      client.createPaymentLink.mockResolvedValue({ idEnlace: 101 });

      const link = await service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session });
      expect(link.reused).toBe(false);
    }
  );

  it("flags a reused link whose amount drifted from the session so it gets re-synced", async () => {
    const { service, client } = buildService();
    client.getPaymentLink.mockResolvedValue({ idEnlace: 100, usable: true, monto: 5 });

    const link = await service.resolvePaymentLink({ paymentSessionId: "ps_victim", amount: 25, data: session });

    expect(link).toMatchObject({ reused: true, inSync: false });
    expect(link.data.monto).toBe(25);
  });

  it("ignores a hostile idEnlace in the session and never queries with it", async () => {
    const { service, client } = buildService();
    client.createPaymentLink.mockResolvedValue({ idEnlace: 7 });

    const link = await service.resolvePaymentLink({
      paymentSessionId: "ps_1",
      amount: 25,
      data: { idEnlace: "100/desactivar" },
    });

    expect(client.getPaymentLink).not.toHaveBeenCalled();
    expect(link.data.idEnlace).toBe(7);
  });

  it.each([["zero", 0], ["NaN", NaN], ["a string", "ten"], ["missing", undefined]])(
    "refuses amount %s",
    async (_name, amount) => {
      const { service, client } = buildService();
      await expect(service.resolvePaymentLink({ paymentSessionId: "ps_1", amount, data: {} })).rejects.toThrow();
      expect(client.createPaymentLink).not.toHaveBeenCalled();
    }
  );
});
