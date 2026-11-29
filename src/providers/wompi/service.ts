import {
  AbstractPaymentProvider,
  isString,
  MedusaError,
  MedusaErrorTypes,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils";
import {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types";
import { createHmac, timingSafeEqual } from "crypto";

import { WompiClient } from "../../lib/wompi-client";
import {
  isEnlaceId,
  isPathSafeId,
  isPlainObject,
  parseAmount,
  positiveNumberOrZero,
  toCents,
} from "../../lib/validation";
import {
  WompiOptions,
  WompiWebhookPayload,
  EnlaceFormaPago,
  EnlacePagoOutput,
  CrearEnlaceDto,
  CantidadCuotas,
  TransaccionCompraOutput,
} from "../../types";

type InjectedDependencies = {
  logger: Logger;
};

type SessionData = Record<string, unknown>;

const HMAC_HEX = /^[0-9a-f]{64}$/i;

const sessionData = (data: unknown): SessionData => (isPlainObject(data) ? data : {});

const nonEmptyString = (value: unknown): value is string => isString(value) && value.trim().length > 0;

class WompiProviderService extends AbstractPaymentProvider<WompiOptions> {
  static identifier = "wompi";

  protected options_: WompiOptions;
  protected client_: WompiClient;
  protected logger_: Logger;

  constructor(container: InjectedDependencies, options: WompiOptions) {
    super(container, options);
    this.options_ = options;
    this.client_ = new WompiClient(options);
    this.logger_ = container.logger;
  }

  static validateOptions(options: Record<any, any>): void | never {
    if (!isPlainObject(options)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi options must be an object");
    }

    for (const key of ["clientId", "clientSecret", "apiSecret"]) {
      if (!nonEmptyString(options[key])) {
        throw new MedusaError(MedusaErrorTypes.INVALID_DATA, `Wompi '${key}' must be a non-empty string`);
      }
    }

    // An env string such as "false" is truthy and would leave test transactions accepted.
    if (options.sandbox !== undefined && typeof options.sandbox !== "boolean") {
      throw new MedusaError(
        MedusaErrorTypes.INVALID_DATA,
        "Wompi 'sandbox' must be a boolean (e.g. process.env.WOMPI_SANDBOX !== \"false\")"
      );
    }
  }

  private getDefaultFormaPago(): EnlaceFormaPago {
    return this.options_.defaultFormaPago ?? {
      permitirTarjetaCreditoDebido: true,
      permitirPagoConPuntoAgricola: true,
      permitirPagoEnCuotasAgricola: true,
      permitirPagoEnBitcoin: true,
      permitePagoQuickPay: true,
    };
  }

  private buildEnlace(sessionId: unknown, amount: unknown, productName?: string): CrearEnlaceDto & { monto: number } {
    if (!nonEmptyString(sessionId)) {
      throw new MedusaError(
        MedusaErrorTypes.INVALID_DATA,
        "Wompi: a payment link requires the payment session id"
      );
    }

    const monto = parseAmount(amount);
    if (monto === undefined) {
      throw new MedusaError(
        MedusaErrorTypes.INVALID_DATA,
        "Wompi: invalid payment amount; it must be a number of at least 0.01"
      );
    }

    const formaPago = this.getDefaultFormaPago();

    return {
      identificadorEnlaceComercio: sessionId,
      monto,
      nombreProducto: productName ?? `Order ${sessionId}`,
      formaPago,
      ...(formaPago.permitirPagoEnCuotasAgricola && {
        cantidadMaximaCuotas: CantidadCuotas.Doce,
      }),
      configuracion: {
        urlWebhook: this.options_.defaultWebhookUrl,
        urlRedirect: this.options_.defaultRedirectUrl,
        notificarTransaccionCliente: true,
      },
      limitesDeUso: {
        cantidadMaximaPagosExitosos: 1,
      },
    };
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const sessionId = sessionData(input.data).session_id;
    const enlaceData = this.buildEnlace(sessionId, input.amount);

    try {
      const response = await this.client_.createPaymentLink(enlaceData);

      return {
        id: String(response.idEnlace),
        data: {
          idEnlace: response.idEnlace,
          urlEnlace: response.urlEnlace,
          urlEnlaceLargo: response.urlEnlaceLargo,
          urlQrCodeEnlace: response.urlQrCodeEnlace,
          estaProductivo: response.estaProductivo,
          session_id: sessionId,
          monto: enlaceData.monto,
        },
      };
    } catch (error) {
      this.logger_.error(`Wompi: Failed to create payment link: ${(error as Error).message}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to create Wompi payment link: ${(error as Error).message}`
      );
    }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;

    if (!isEnlaceId(idEnlace)) {
      this.logger_.warn("Wompi: cannot authorize a payment session without a valid idEnlace");
      return { status: PaymentSessionStatus.PENDING, data };
    }

    let enlace: EnlacePagoOutput;
    try {
      enlace = await this.client_.getPaymentLink(idEnlace);
    } catch (error) {
      const message = (error as Error | undefined)?.message ?? String(error);
      this.logger_.error(`Wompi: Failed to query enlace ${idEnlace}: ${message}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to verify Wompi payment for enlace ${idEnlace}: ${message}`
      );
    }

    if (!isPlainObject(enlace)) {
      this.logger_.error(`Wompi: unexpected response while querying enlace ${idEnlace}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to verify Wompi payment for enlace ${idEnlace}: unexpected response`
      );
    }

    if (enlace.idEnlace !== undefined && enlace.idEnlace !== idEnlace) {
      this.logger_.error(`Wompi: asked for enlace ${idEnlace} but received enlace ${String(enlace.idEnlace)}`);
      return { status: PaymentSessionStatus.PENDING, data };
    }

    const approvedTx = this.findApprovedTransaction(enlace);

    if (!approvedTx) {
      return { status: PaymentSessionStatus.PENDING, data };
    }

    const paid = Math.max(positiveNumberOrZero(approvedTx.monto), positiveNumberOrZero(approvedTx.montoOriginal));
    // Sessions created before `monto` was stored have nothing to compare against.
    const hasExpected = data.monto !== undefined;
    const expected = typeof data.monto === "number" ? parseAmount(data.monto) : undefined;

    if (paid <= 0 || (hasExpected && (expected === undefined || toCents(paid) < toCents(expected)))) {
      this.logger_.error(
        `Wompi: enlace ${idEnlace} has an approved transaction (${String(approvedTx.idTransaccion)}) ` +
          `for ${paid} but the payment session expects ${String(data.monto)}. ` +
          "Not authorizing; review it in the Wompi panel."
      );
      return {
        status: PaymentSessionStatus.ERROR,
        data: {
          ...data,
          idTransaccion: approvedTx.idTransaccion,
          error_message: `Paid amount ${paid} does not cover the expected ${String(data.monto)}`,
        },
      };
    }

    return {
      status: PaymentSessionStatus.CAPTURED,
      data: this.mergeTransaction(data, approvedTx, idEnlace),
    };
  }

  private mergeTransaction(data: SessionData, tx: TransaccionCompraOutput, idEnlace: number): SessionData {
    return {
      ...data,
      ...(tx as unknown as SessionData),
      session_id: data.session_id,
      idEnlace,
    };
  }

  private findApprovedTransaction(enlace: EnlacePagoOutput): TransaccionCompraOutput | undefined {
    if (this.isSuccessful(enlace.transaccionCompra)) {
      return enlace.transaccionCompra;
    }

    const transacciones: unknown = enlace.transacciones;
    if (!Array.isArray(transacciones)) {
      return undefined;
    }

    return transacciones.find((tx): tx is TransaccionCompraOutput => this.isSuccessful(tx));
  }

  private isSuccessful(tx: unknown): tx is TransaccionCompraOutput {
    if (!isPlainObject(tx) || tx.esAprobada !== true) {
      return false;
    }

    return this.options_.sandbox === false ? tx.esReal === true : true;
  }

  // Wompi captures at payment time.
  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    return { data: input.data ?? {} };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;

    if (!isEnlaceId(idEnlace)) {
      return { data };
    }

    try {
      const result = await this.client_.deactivatePaymentLink(idEnlace);
      return { data: result as unknown as Record<string, unknown> };
    } catch (error) {
      this.logger_.warn(`Wompi: Failed to deactivate link ${idEnlace}: ${(error as Error).message}`);
      return { data };
    }
  }

  // Wompi has no refund API: the refund is recorded here and must be processed in the Wompi panel.
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    this.logger_.warn(
      `Wompi: Refund of ${input.amount} registered in Medusa. ` +
        "Process the actual refund via https://panel.wompi.sv or Banco Agricola."
    );

    return {
      data: {
        ...(input.data ?? {}),
        refund_status: "pending_manual",
        refund_amount: input.amount,
        refund_note: "Process via panel.wompi.sv or Banco Agricola",
      },
    };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;
    const idTransaccion = data.idTransaccion;

    // idTransaccion can be storefront-supplied at session creation, so the session's own enlace wins.
    if (isEnlaceId(idEnlace)) {
      try {
        const enlace = await this.client_.getPaymentLink(idEnlace);
        if (!isPlainObject(enlace)) {
          return { status: "pending", data };
        }

        const approvedTx = this.findApprovedTransaction(enlace);
        if (approvedTx) {
          return { status: "captured", data: this.mergeTransaction(data, approvedTx, idEnlace) };
        }
        if (!enlace.usable) {
          return { status: "canceled", data };
        }
        return { status: "pending", data };
      } catch {
        return { status: "pending", data };
      }
    }

    if (isPathSafeId(idTransaccion)) {
      try {
        const tx: unknown = await this.client_.getTransaction(idTransaccion);
        if (this.isSuccessful(tx)) {
          return { status: "captured", data: tx as unknown as Record<string, unknown> };
        }

        const details = isPlainObject(tx) ? tx : {};
        return {
          status: "error",
          data: {
            ...details,
            error_message:
              details.esAprobada === true
                ? "Test transaction received while sandbox is disabled"
                : (isString(details.mensaje) && details.mensaje) || "Transaction was not approved",
          },
        };
      } catch (error) {
        this.logger_.warn(`Wompi: Failed to get transaction ${idTransaccion}: ${(error as Error).message}`);
        return { status: "pending", data };
      }
    }

    return { status: "pending", data };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;

    if (!isEnlaceId(idEnlace)) {
      return { data };
    }

    try {
      const enlace = await this.client_.getPaymentLink(idEnlace);
      return { data: enlace as unknown as Record<string, unknown> };
    } catch (error) {
      this.logger_.warn(`Wompi: Failed to retrieve link ${idEnlace}: ${(error as Error).message}`);
      return { data };
    }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;

    if (!isEnlaceId(idEnlace)) {
      return { data };
    }

    const monto = parseAmount(input.amount);
    if (monto === undefined) {
      throw new MedusaError(
        MedusaErrorTypes.INVALID_DATA,
        "Wompi: invalid payment amount; it must be a number of at least 0.01"
      );
    }

    const sessionId = isString(data.session_id) ? data.session_id : "";

    try {
      const updatedEnlace = await this.client_.updatePaymentLink(idEnlace, {
        identificadorEnlaceComercio: sessionId,
        monto,
        nombreProducto: `Order ${sessionId}`,
      });

      return {
        data: {
          ...(updatedEnlace as unknown as Record<string, unknown>),
          idEnlace,
          session_id: sessionId,
          monto,
        },
      };
    } catch (error) {
      // Swallowing this would leave the link payable at the previous amount.
      this.logger_.error(`Wompi: Failed to update link ${idEnlace}: ${(error as Error).message}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to update Wompi payment link ${idEnlace}: ${(error as Error).message}`
      );
    }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const idEnlace = sessionData(input.data).idEnlace;

    if (isEnlaceId(idEnlace)) {
      try {
        await this.client_.deactivatePaymentLink(idEnlace);
      } catch (error) {
        this.logger_.warn(`Wompi: Failed to deactivate link ${idEnlace}: ${(error as Error).message}`);
      }
    }

    return {};
  }

  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    const webhookData = this.validateWebhookSignature(payload) as Partial<WompiWebhookPayload> | null;

    if (!isPlainObject(webhookData)) {
      this.logger_.warn("Wompi webhook: body is not a JSON object");
      return { action: PaymentActions.NOT_SUPPORTED };
    }

    if (webhookData.ResultadoTransaccion !== "ExitosaAprobada") {
      this.logger_.info(
        `Wompi webhook: tx ${String(webhookData.IdTransaccion)} result: ${String(webhookData.ResultadoTransaccion)}`
      );
      return { action: PaymentActions.NOT_SUPPORTED };
    }

    if (this.options_.sandbox === false && webhookData.EsProductiva !== true) {
      this.logger_.warn(
        `Wompi webhook: ignoring test transaction ${String(webhookData.IdTransaccion)} because sandbox is disabled`
      );
      return { action: PaymentActions.NOT_SUPPORTED };
    }

    const enlacePago: unknown = webhookData.EnlacePago;
    const sessionId = isPlainObject(enlacePago) ? enlacePago.IdentificadorEnlaceComercio : undefined;

    if (!nonEmptyString(sessionId)) {
      this.logger_.warn("Wompi webhook: missing IdentificadorEnlaceComercio, cannot match payment session");
      return { action: PaymentActions.NOT_SUPPORTED };
    }

    const amount = positiveNumberOrZero(webhookData.Monto);
    if (amount <= 0) {
      this.logger_.warn(`Wompi webhook: tx ${String(webhookData.IdTransaccion)} has an invalid Monto`);
      return { action: PaymentActions.NOT_SUPPORTED };
    }

    return {
      action: PaymentActions.SUCCESSFUL,
      data: { session_id: sessionId, amount },
    };
  }

  protected validateWebhookSignature(data: ProviderWebhookPayload["payload"]): unknown {
    const secret = this.options_.apiSecret;
    if (!nonEmptyString(secret)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi: apiSecret is not configured");
    }

    const headers = isPlainObject(data?.headers) ? data.headers : {};
    const headerValue = headers["wompi_hash"] ?? headers["Wompi_Hash"] ?? headers["WOMPI_HASH"];
    const candidate: unknown = Array.isArray(headerValue) ? headerValue[0] : headerValue;

    if (!nonEmptyString(candidate)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Missing wompi_hash header");
    }

    const receivedHash = candidate.trim();
    const rawBody = this.getWebhookRawBody(data);
    const body = rawBody ?? JSON.stringify(data.data);

    if (body === undefined) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Invalid Wompi webhook signature");
    }

    const computed = createHmac("sha256", secret).update(body).digest();
    const received = HMAC_HEX.test(receivedHash) ? Buffer.from(receivedHash, "hex") : Buffer.alloc(0);

    if (received.length !== computed.length || !timingSafeEqual(received, computed)) {
      this.logger_.warn("Wompi webhook: wompi_hash does not match the HMAC of the request body");
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Invalid Wompi webhook signature");
    }

    // Act on the verified bytes, not on the separately supplied parsed body.
    if (rawBody === undefined) {
      return data.data;
    }

    try {
      return JSON.parse(isString(rawBody) ? rawBody : rawBody.toString("utf8"));
    } catch {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi webhook body is not valid JSON");
    }
  }

  // Wompi signs the exact bytes sent. A Buffer becomes { type: "Buffer", data } after a serializing event bus.
  private getWebhookRawBody(data: ProviderWebhookPayload["payload"]): string | Buffer | undefined {
    const raw = data.rawData as unknown;

    if (isString(raw) || Buffer.isBuffer(raw)) {
      return raw;
    }

    if (raw instanceof Uint8Array) {
      return Buffer.from(raw);
    }

    if (
      isPlainObject(raw) &&
      raw.type === "Buffer" &&
      Array.isArray(raw.data) &&
      raw.data.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    ) {
      return Buffer.from(raw.data as number[]);
    }

    if (raw !== undefined && raw !== null) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Invalid Wompi webhook signature");
    }

    this.logger_.warn("Wompi webhook: raw body unavailable, validating against the re-serialized payload");
    return undefined;
  }

  // Reuses the session's link while it is payable, so repeated calls never replace it or leave a second one.
  async resolvePaymentLink(input: {
    paymentSessionId: string;
    amount: unknown;
    data?: unknown;
  }): Promise<{ reused: boolean; inSync: boolean; data: SessionData }> {
    const monto = parseAmount(input?.amount);
    if (monto === undefined || !nonEmptyString(input?.paymentSessionId)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi: invalid payment session or amount");
    }

    const data = sessionData(input.data);
    const idEnlace = data.idEnlace;

    if (isEnlaceId(idEnlace)) {
      let enlace: EnlacePagoOutput;
      try {
        enlace = await this.client_.getPaymentLink(idEnlace);
      } catch (error) {
        const message = (error as Error | undefined)?.message ?? String(error);
        throw new MedusaError(
          MedusaErrorTypes.UNEXPECTED_STATE,
          `Failed to check Wompi payment link ${idEnlace}: ${message}`
        );
      }

      if (!isPlainObject(enlace) || (enlace.idEnlace !== undefined && enlace.idEnlace !== idEnlace)) {
        throw new MedusaError(
          MedusaErrorTypes.UNEXPECTED_STATE,
          `Failed to check Wompi payment link ${idEnlace}: unexpected response`
        );
      }

      if (this.findApprovedTransaction(enlace)) {
        throw new MedusaError(
          MedusaErrorTypes.NOT_ALLOWED,
          "This payment session has already been paid. Complete the cart instead of creating a new payment link."
        );
      }

      if (enlace.usable === true) {
        return {
          reused: true,
          inSync: toCents(positiveNumberOrZero(enlace.monto)) === toCents(monto),
          data: {
            ...data,
            idEnlace,
            urlEnlace: enlace.urlEnlace ?? data.urlEnlace,
            urlEnlaceLargo: enlace.urlEnlaceLargo ?? data.urlEnlaceLargo,
            urlQrCodeEnlace: enlace.urlQrCodeEnlace ?? data.urlQrCodeEnlace,
            estaProductivo: enlace.estaProductivo ?? data.estaProductivo,
            session_id: input.paymentSessionId,
            monto,
          },
        };
      }
    }

    const link = await this.createPaymentLink({ paymentSessionId: input.paymentSessionId, amount: monto });

    return {
      reused: false,
      inSync: false,
      data: {
        idEnlace: link.idEnlace,
        urlEnlace: link.urlEnlace,
        urlEnlaceLargo: link.urlEnlaceLargo,
        urlQrCodeEnlace: link.urlQrCodeEnlace,
        estaProductivo: link.estaProductivo,
        session_id: input.paymentSessionId,
        monto,
      },
    };
  }

  async createPaymentLink(input: { paymentSessionId: string; amount: number; productName?: string }) {
    return this.client_.createPaymentLink(
      this.buildEnlace(input?.paymentSessionId, input?.amount, input?.productName)
    );
  }
}

export default WompiProviderService;
