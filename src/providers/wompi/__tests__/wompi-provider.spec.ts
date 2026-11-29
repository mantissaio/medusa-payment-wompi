import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import WompiProviderService from "../service";
import { createHmac } from "crypto";

const mockClient = () => ({
  createPaymentLink: jest.fn(),
  getPaymentLink: jest.fn(),
  updatePaymentLink: jest.fn(),
  deactivatePaymentLink: jest.fn(),
  activatePaymentLink: jest.fn(),
  getTransaction: jest.fn(),
  tokenizeCard: jest.fn(),
  getTokenizedCards: jest.fn(),
  deleteTokenizedCard: jest.fn(),
  createRecurringLink: jest.fn(),
  getRecurringLink: jest.fn(),
  updateRecurringLink: jest.fn(),
  deactivateRecurringLink: jest.fn(),
  getBusinessInfo: jest.fn(),
});

const buildService = (overrides: Record<string, unknown> = {}) => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
  const container = { logger };
  const options = {
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    apiSecret: "test-api-secret",
    sandbox: true,
    defaultWebhookUrl: "https://example.com/hooks/payment/wompi_wompi",
    defaultRedirectUrl: "https://example.com/checkout/confirm",
    ...overrides,
  };

  const service = new WompiProviderService(container, options);
  const client = mockClient();
  (service as any).client_ = client;

  return { service, client, logger, options };
};

describe("WompiProviderService", () => {
  beforeEach(() => jest.resetAllMocks());
  afterEach(() => jest.useRealTimers());

  describe("validateOptions", () => {
    it("throws when clientId is missing", () => {
      expect(() => WompiProviderService.validateOptions({ clientSecret: "x", apiSecret: "x" })).toThrow(
        "clientId"
      );
    });

    it("throws when clientSecret is missing", () => {
      expect(() => WompiProviderService.validateOptions({ clientId: "x", apiSecret: "x" })).toThrow(
        "clientSecret"
      );
    });

    it("throws when apiSecret is missing", () => {
      expect(() => WompiProviderService.validateOptions({ clientId: "x", clientSecret: "x" })).toThrow(
        "apiSecret"
      );
    });

    it("passes with valid options", () => {
      expect(() =>
        WompiProviderService.validateOptions({ clientId: "x", clientSecret: "y", apiSecret: "z" })
      ).not.toThrow();
    });
  });

  describe("initiatePayment", () => {
    it("creates a payment link and returns the enlace data", async () => {
      const { service, client } = buildService();

      client.createPaymentLink.mockResolvedValueOnce({
        idEnlace: 123,
        urlEnlace: "https://lk.wompi.sv/abc",
        urlEnlaceLargo: "https://wompi.sv/pago/abc",
        urlQrCodeEnlace: "https://wompi.sv/qr/abc",
        estaProductivo: false,
      });

      const result = await service.initiatePayment({
        amount: 25.5,
        currency_code: "USD",
        data: { session_id: "ps_123" },
      } as any);

      expect(result.id).toBe("123");
      expect(result.data?.urlEnlace).toBe("https://lk.wompi.sv/abc");
      expect(result.data?.session_id).toBe("ps_123");

      const callArg = client.createPaymentLink.mock.calls[0][0];
      expect(callArg.identificadorEnlaceComercio).toBe("ps_123");
      expect(callArg.monto).toBe(25.5);
      expect(callArg.limitesDeUso.cantidadMaximaPagosExitosos).toBe(1);
      expect(callArg.formaPago.permitirTarjetaCreditoDebido).toBe(true);
    });

    it("throws on API failure", async () => {
      const { service, client } = buildService();
      client.createPaymentLink.mockRejectedValueOnce(new Error("timeout"));

      await expect(
        service.initiatePayment({ amount: 10, currency_code: "USD", data: { session_id: "ps_x" } } as any)
      ).rejects.toThrow("Failed to create Wompi payment link");
    });
  });

  describe("authorizePayment", () => {
    it("returns CAPTURED when transaccionCompra is approved", async () => {
      const { service, client } = buildService();

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 100,
        transaccionCompra: { esAprobada: true, idTransaccion: "tx_1", monto: 10 },
        transacciones: [],
      });

      const result = await service.authorizePayment({
        data: { idEnlace: 100, session_id: "ps_100" },
      } as any);

      expect(result.status).toBe("captured");
      expect(result.data?.idEnlace).toBe(100);
      expect(result.data?.idTransaccion).toBe("tx_1");
      expect(result.data?.session_id).toBe("ps_100");
    });

    it("returns CAPTURED from transacciones array fallback", async () => {
      const { service, client } = buildService();

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 101,
        transaccionCompra: null,
        transacciones: [
          { esAprobada: false, idTransaccion: "tx_fail" },
          { esAprobada: true, idTransaccion: "tx_ok", monto: 20 },
        ],
      });

      const result = await service.authorizePayment({ data: { idEnlace: 101 } } as any);
      expect(result.status).toBe("captured");
      expect(result.data?.idTransaccion).toBe("tx_ok");
    });

    it("returns PENDING when the enlace has no approved transaction", async () => {
      const { service, client } = buildService();

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 102,
        transaccionCompra: null,
        transacciones: [{ esAprobada: false, idTransaccion: "tx_fail" }],
      });

      const result = await service.authorizePayment({ data: { idEnlace: 102 } } as any);
      expect(result.status).toBe("pending");
    });

    it("returns PENDING when idEnlace is missing", async () => {
      const { service, client } = buildService();
      const result = await service.authorizePayment({ data: {} } as any);

      expect(result.status).toBe("pending");
      expect(client.getPaymentLink).not.toHaveBeenCalled();
    });

    it("returns ERROR when the paid amount is lower than the session amount", async () => {
      const { service, client, logger } = buildService();

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 104,
        transaccionCompra: { esAprobada: true, idTransaccion: "tx_low", monto: 10 },
      });

      const result = await service.authorizePayment({ data: { idEnlace: 104, monto: 25.5 } } as any);

      expect(result.status).toBe("error");
      expect(result.data?.idTransaccion).toBe("tx_low");
      expect(logger.error).toHaveBeenCalled();
    });

    it("returns CAPTURED when the paid amount covers the session amount", async () => {
      const { service, client } = buildService();

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 105,
        transaccionCompra: { esAprobada: true, idTransaccion: "tx_ok", monto: 25.5 },
      });

      const result = await service.authorizePayment({ data: { idEnlace: 105, monto: 25.5 } } as any);
      expect(result.status).toBe("captured");
    });

    it("rejects test transactions when sandbox is disabled", async () => {
      const { service, client } = buildService({ sandbox: false });

      client.getPaymentLink.mockResolvedValue({
        idEnlace: 106,
        transaccionCompra: { esAprobada: true, esReal: false, idTransaccion: "tx_test", monto: 10 },
        transacciones: [{ esAprobada: true, esReal: false, idTransaccion: "tx_test", monto: 10 }],
      });

      const result = await service.authorizePayment({ data: { idEnlace: 106 } } as any);
      expect(result.status).toBe("pending");
    });

    it("accepts real transactions when sandbox is disabled", async () => {
      const { service, client } = buildService({ sandbox: false });

      client.getPaymentLink.mockResolvedValueOnce({
        idEnlace: 107,
        transaccionCompra: { esAprobada: true, esReal: true, idTransaccion: "tx_real", monto: 10 },
      });

      const result = await service.authorizePayment({ data: { idEnlace: 107 } } as any);
      expect(result.status).toBe("captured");
    });

    it("throws when the enlace cannot be verified with Wompi", async () => {
      const { service, client } = buildService();
      client.getPaymentLink.mockRejectedValueOnce(new Error("Wompi down"));

      await expect(service.authorizePayment({ data: { idEnlace: 103 } } as any)).rejects.toThrow(
        "Failed to verify Wompi payment"
      );
    });
  });

  describe("updatePayment", () => {
    it("updates the payment link amount", async () => {
      const { service, client } = buildService();
      client.updatePaymentLink.mockResolvedValueOnce({ idEnlace: 150, monto: 30 });

      const result = await service.updatePayment({
        amount: 30,
        currency_code: "USD",
        data: { idEnlace: 150, session_id: "ps_150" },
      } as any);

      expect(client.updatePaymentLink).toHaveBeenCalledWith(
        150,
        expect.objectContaining({ monto: 30, identificadorEnlaceComercio: "ps_150" })
      );
      expect(result.data?.session_id).toBe("ps_150");
    });

    it("throws when the link cannot be updated", async () => {
      const { service, client } = buildService();
      client.updatePaymentLink.mockRejectedValueOnce(new Error("Enlace no editable"));

      await expect(
        service.updatePayment({ amount: 30, currency_code: "USD", data: { idEnlace: 151 } } as any)
      ).rejects.toThrow("Failed to update Wompi payment link 151");
    });
  });

  describe("capturePayment", () => {
    it("is a no-op that returns existing data", async () => {
      const { service } = buildService();
      const result = await service.capturePayment({ data: { foo: "bar" } } as any);
      expect(result.data).toEqual({ foo: "bar" });
    });
  });

  describe("cancelPayment", () => {
    it("deactivates the payment link", async () => {
      const { service, client } = buildService();
      client.deactivatePaymentLink.mockResolvedValueOnce({ idEnlace: 200, usable: false });

      await service.cancelPayment({ data: { idEnlace: 200 } } as any);
      expect(client.deactivatePaymentLink).toHaveBeenCalledWith(200);
    });

    it("returns gracefully when idEnlace is missing", async () => {
      const { service, client } = buildService();
      const result = await service.cancelPayment({ data: {} } as any);
      expect(client.deactivatePaymentLink).not.toHaveBeenCalled();
      expect(result.data).toEqual({});
    });
  });

  describe("refundPayment", () => {
    it("returns pending_manual refund data without throwing", async () => {
      const { service } = buildService();
      const result = await service.refundPayment({ amount: 10, data: { idEnlace: 100 } } as any);
      expect(result.data?.refund_status).toBe("pending_manual");
      expect(result.data?.refund_amount).toBe(10);
      expect(result.data?.idEnlace).toBe(100);
    });
  });

  describe("getPaymentStatus", () => {
    it("returns captured when transaction is approved", async () => {
      const { service, client } = buildService();
      client.getTransaction.mockResolvedValueOnce({ esAprobada: true, monto: 15 });

      const result = await service.getPaymentStatus({ data: { idTransaccion: "tx_1" } } as any);
      expect(result.status).toBe("captured");
    });

    it("returns error when transaction is rejected", async () => {
      const { service, client } = buildService();
      client.getTransaction.mockResolvedValueOnce({
        esAprobada: false,
        mensaje: "Fondos insuficientes",
      });

      const result = await service.getPaymentStatus({ data: { idTransaccion: "tx_2" } } as any);
      expect(result.status).toBe("error");
      expect(result.data?.error_message).toBe("Fondos insuficientes");
    });

    it("falls back to enlace lookup when no idTransaccion", async () => {
      const { service, client } = buildService();
      client.getPaymentLink.mockResolvedValueOnce({
        transaccionCompra: { esAprobada: true },
        usable: true,
      });

      const result = await service.getPaymentStatus({ data: { idEnlace: 300 } } as any);
      expect(result.status).toBe("captured");
    });

    it("returns canceled when enlace is not usable", async () => {
      const { service, client } = buildService();
      client.getPaymentLink.mockResolvedValueOnce({
        transaccionCompra: null,
        usable: false,
      });

      const result = await service.getPaymentStatus({ data: { idEnlace: 301 } } as any);
      expect(result.status).toBe("canceled");
    });
  });

  describe("deletePayment", () => {
    it("deactivates the link", async () => {
      const { service, client } = buildService();
      client.deactivatePaymentLink.mockResolvedValueOnce({});

      await service.deletePayment({ data: { idEnlace: 400 } } as any);
      expect(client.deactivatePaymentLink).toHaveBeenCalledWith(400);
    });

    it("swallows errors gracefully", async () => {
      const { service, client } = buildService();
      client.deactivatePaymentLink.mockRejectedValueOnce(new Error("network"));

      const result = await service.deletePayment({ data: { idEnlace: 401 } } as any);
      expect(result).toEqual({});
    });
  });

  describe("getWebhookActionAndData", () => {
    const makePayload = (body: Record<string, unknown>, secret: string) => {
      const raw = JSON.stringify(body);
      const hmac = createHmac("sha256", secret);
      hmac.update(raw);
      const hash = hmac.digest("hex");

      return {
        data: body,
        rawData: raw,
        headers: { wompi_hash: hash, "content-type": "application/json" },
      };
    };

    it("returns SUCCESSFUL for ExitosaAprobada with valid HMAC", async () => {
      const { service, options } = buildService();

      const body = {
        ResultadoTransaccion: "ExitosaAprobada",
        Monto: 50,
        IdTransaccion: "tx_abc",
        EnlacePago: { Id: 500, IdentificadorEnlaceComercio: "ps_xyz", NombreProducto: "Test" },
      };

      const payload = makePayload(body, options.apiSecret);
      const result = await service.getWebhookActionAndData(payload as any);

      expect(result.action).toBe("captured");
      expect((result as any).data.session_id).toBe("ps_xyz");
      expect((result as any).data.amount).toBe(50);
    });

    it("returns NOT_SUPPORTED for non-approved transactions", async () => {
      const { service, options } = buildService();

      const body = {
        ResultadoTransaccion: "Fallida",
        Monto: 10,
        IdTransaccion: "tx_fail",
        EnlacePago: { Id: 501, IdentificadorEnlaceComercio: "ps_fail" },
      };

      const payload = makePayload(body, options.apiSecret);
      const result = await service.getWebhookActionAndData(payload as any);
      expect(result.action).toBe("not_supported");
    });

    it("throws on invalid HMAC signature", async () => {
      const { service } = buildService();

      const payload = {
        data: { ResultadoTransaccion: "ExitosaAprobada" },
        rawData: '{"ResultadoTransaccion":"ExitosaAprobada"}',
        headers: { wompi_hash: "invalid_hash" },
      };

      await expect(service.getWebhookActionAndData(payload as any)).rejects.toThrow(
        "Invalid Wompi webhook signature"
      );
    });

    it("validates the HMAC against the raw body bytes, not the parsed payload", async () => {
      const { service, options } = buildService();

      // Valid JSON that does not survive a JSON.parse/JSON.stringify round trip
      const raw =
        '{"ResultadoTransaccion":"ExitosaAprobada","Monto":25.0,"IdTransaccion":"tx_raw",' +
        '"EnlacePago":{"Id":502,"IdentificadorEnlaceComercio":"ps_raw","NombreProducto":"Camisa Az\\u00FAl"}}';
      const hash = createHmac("sha256", options.apiSecret).update(raw).digest("hex");
      const rawBuffer = Buffer.from(raw, "utf8");

      expect(JSON.stringify(JSON.parse(raw))).not.toBe(raw);

      for (const rawData of [raw, rawBuffer, JSON.parse(JSON.stringify(rawBuffer))]) {
        const result = await service.getWebhookActionAndData({
          data: JSON.parse(raw),
          rawData,
          headers: { wompi_hash: hash },
        } as any);

        expect(result.action).toBe("captured");
        expect((result as any).data.session_id).toBe("ps_raw");
      }
    });

    it("ignores test transactions when sandbox is disabled", async () => {
      const body = {
        ResultadoTransaccion: "ExitosaAprobada",
        Monto: 5,
        IdTransaccion: "tx_test",
        EsProductiva: false,
        EnlacePago: { Id: 505, IdentificadorEnlaceComercio: "ps_test" },
      };

      const production = buildService({ sandbox: false });
      const ignored = await production.service.getWebhookActionAndData(
        makePayload(body, production.options.apiSecret) as any
      );
      expect(ignored.action).toBe("not_supported");

      const real = await production.service.getWebhookActionAndData(
        makePayload({ ...body, EsProductiva: true }, production.options.apiSecret) as any
      );
      expect(real.action).toBe("captured");

      const sandbox = buildService();
      const accepted = await sandbox.service.getWebhookActionAndData(
        makePayload(body, sandbox.options.apiSecret) as any
      );
      expect(accepted.action).toBe("captured");
    });

    it("accepts an upper-case wompi_hash", async () => {
      const { service, options } = buildService();
      const payload = makePayload(
        {
          ResultadoTransaccion: "ExitosaAprobada",
          Monto: 5,
          EnlacePago: { Id: 503, IdentificadorEnlaceComercio: "ps_upper" },
        },
        options.apiSecret
      );
      payload.headers.wompi_hash = payload.headers.wompi_hash.toUpperCase();

      const result = await service.getWebhookActionAndData(payload as any);
      expect(result.action).toBe("captured");
    });

    it("rejects a body that was tampered with after signing", async () => {
      const { service, options } = buildService();
      const payload = makePayload(
        {
          ResultadoTransaccion: "ExitosaAprobada",
          Monto: 5,
          EnlacePago: { Id: 504, IdentificadorEnlaceComercio: "ps_a" },
        },
        options.apiSecret
      );
      payload.rawData = payload.rawData.replace("ps_a", "ps_b");

      await expect(service.getWebhookActionAndData(payload as any)).rejects.toThrow(
        "Invalid Wompi webhook signature"
      );
    });

    it("does not log the expected signature on mismatch", async () => {
      const { service, logger, options } = buildService();
      const raw = '{"ResultadoTransaccion":"ExitosaAprobada"}';
      const expected = createHmac("sha256", options.apiSecret).update(raw).digest("hex");

      await expect(
        service.getWebhookActionAndData({
          data: JSON.parse(raw),
          rawData: raw,
          headers: { wompi_hash: "00".repeat(32) },
        } as any)
      ).rejects.toThrow("Invalid Wompi webhook signature");

      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(expected);
    });

    it("throws when wompi_hash header is missing", async () => {
      const { service } = buildService();

      const payload = {
        data: {},
        rawData: "{}",
        headers: {},
      };

      await expect(service.getWebhookActionAndData(payload as any)).rejects.toThrow("Missing wompi_hash");
    });
  });

  describe("createPaymentLink (public helper)", () => {
    it("calls client with correct defaults", async () => {
      const { service, client } = buildService();

      client.createPaymentLink.mockResolvedValueOnce({
        idEnlace: 600,
        urlEnlace: "https://lk.wompi.sv/test",
      });

      const result = await service.createPaymentLink({
        paymentSessionId: "ps_helper",
        amount: 99.99,
      });

      expect(result.idEnlace).toBe(600);
      const arg = client.createPaymentLink.mock.calls[0][0];
      expect(arg.identificadorEnlaceComercio).toBe("ps_helper");
      expect(arg.monto).toBe(99.99);
      expect(arg.configuracion.urlWebhook).toBe("https://example.com/hooks/payment/wompi_wompi");
    });
  });
});
