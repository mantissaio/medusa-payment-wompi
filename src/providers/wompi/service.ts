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

const toCents = (amount: number): number => Math.round(amount * 100);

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
    if (!options.clientId || !isString(options.clientId)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi 'clientId' must be a non-empty string");
    }
    if (!options.clientSecret || !isString(options.clientSecret)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi 'clientSecret' must be a non-empty string");
    }
    if (!options.apiSecret || !isString(options.apiSecret)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Wompi 'apiSecret' must be a non-empty string");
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

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const sessionId = input.data?.session_id as string | undefined;

    const formaPago = this.getDefaultFormaPago();
    const enlaceData: CrearEnlaceDto = {
      identificadorEnlaceComercio: sessionId ?? "",
      monto: Number(input.amount),
      nombreProducto: `Order ${sessionId ?? "unknown"}`,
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

  /**
   * Wompi is auto-capture: the charge happens when the customer completes the
   * payment on the hosted page. Authorization therefore means "Wompi reports an
   * approved transaction on this enlace", in which case we return CAPTURED.
   *
   * The enlace is always queried, including when Medusa calls this method while
   * processing a webhook, so a session is never authorized on the caller's word
   * alone. Without an approved transaction the session stays PENDING and Medusa
   * refuses to complete the cart.
   */
  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (!idEnlace) {
      this.logger_.warn("Wompi: cannot authorize a payment session without an idEnlace");
      return { status: PaymentSessionStatus.PENDING, data: input.data ?? {} };
    }

    let enlace: EnlacePagoOutput;
    try {
      enlace = await this.client_.getPaymentLink(idEnlace);
    } catch (error) {
      this.logger_.error(`Wompi: Failed to query enlace ${idEnlace}: ${(error as Error).message}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to verify Wompi payment for enlace ${idEnlace}: ${(error as Error).message}`
      );
    }

    const approvedTx = this.findApprovedTransaction(enlace);

    if (!approvedTx) {
      return { status: PaymentSessionStatus.PENDING, data: input.data ?? {} };
    }

    // Wompi's docs recommend checking that the paid amount matches what was
    // meant to be charged. `monto` is stored on the session when the link is
    // created or updated; sessions created before that have nothing to compare.
    const expected = Number(input.data?.monto);
    const paid = Math.max(Number(approvedTx.monto) || 0, Number(approvedTx.montoOriginal) || 0);

    if (Number.isFinite(expected) && expected > 0 && toCents(paid) < toCents(expected)) {
      this.logger_.error(
        `Wompi: enlace ${idEnlace} was paid ${paid} but the payment session expects ${expected} ` +
          `(transaction ${approvedTx.idTransaccion}). Not authorizing; review it in the Wompi panel.`
      );
      return {
        status: PaymentSessionStatus.ERROR,
        data: {
          ...(input.data ?? {}),
          idTransaccion: approvedTx.idTransaccion,
          error_message: `Paid amount ${paid} is lower than the expected ${expected}`,
        },
      };
    }

    return {
      status: PaymentSessionStatus.CAPTURED,
      data: {
        ...(input.data ?? {}),
        ...(approvedTx as unknown as Record<string, unknown>),
        idEnlace,
      },
    };
  }

  private findApprovedTransaction(enlace: EnlacePagoOutput): TransaccionCompraOutput | undefined {
    if (enlace.transaccionCompra && this.isSuccessful(enlace.transaccionCompra)) {
      return enlace.transaccionCompra;
    }

    return enlace.transacciones?.find((tx) => this.isSuccessful(tx));
  }

  /**
   * Wompi's rule for a successful charge is `esAprobada` and `esReal`. `esReal`
   * is false for every transaction of a business in development mode, where
   * Wompi approves any card, so it is only enforced when `sandbox` is `false`.
   */
  private isSuccessful(tx: TransaccionCompraOutput): boolean {
    if (!tx.esAprobada) {
      return false;
    }

    return this.options_.sandbox === false ? tx.esReal === true : true;
  }

  // No-op: Wompi auto-captures
  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    return { data: input.data ?? {} };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (!idEnlace) {
      return { data: input.data ?? {} };
    }

    try {
      const result = await this.client_.deactivatePaymentLink(idEnlace);
      return { data: result as unknown as Record<string, unknown> };
    } catch (error) {
      this.logger_.warn(`Wompi: Failed to deactivate link ${idEnlace}: ${(error as Error).message}`);
      return { data: input.data ?? {} };
    }
  }

  /**
   * Wompi has no refund API. We record the refund in Medusa for traceability
   * but the actual fund return must be processed manually via panel.wompi.sv
   */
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
    const idTransaccion = input.data?.idTransaccion as string | undefined;
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (idTransaccion) {
      try {
        const tx = await this.client_.getTransaction(idTransaccion);
        if (this.isSuccessful(tx)) {
          return { status: "captured", data: tx as unknown as Record<string, unknown> };
        }
        return {
          status: "error",
          data: {
            ...(tx as unknown as Record<string, unknown>),
            error_message: tx.esAprobada
              ? "Test transaction received while sandbox is disabled"
              : (tx.mensaje ?? "Transaction was not approved"),
          },
        };
      } catch (error) {
        this.logger_.warn(`Wompi: Failed to get transaction ${idTransaccion}: ${(error as Error).message}`);
        return { status: "pending", data: input.data ?? {} };
      }
    }

    if (idEnlace) {
      try {
        const enlace = await this.client_.getPaymentLink(idEnlace);
        const approvedTx = this.findApprovedTransaction(enlace);
        if (approvedTx) {
          return {
            status: "captured",
            data: {
              ...(input.data ?? {}),
              ...(approvedTx as unknown as Record<string, unknown>),
              idEnlace,
            },
          };
        }
        if (!enlace.usable) {
          return { status: "canceled", data: input.data ?? {} };
        }
        return { status: "pending", data: input.data ?? {} };
      } catch {
        return { status: "pending", data: input.data ?? {} };
      }
    }

    return { status: "pending", data: input.data ?? {} };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (!idEnlace) {
      return { data: input.data ?? {} };
    }

    try {
      const enlace = await this.client_.getPaymentLink(idEnlace);
      return { data: enlace as unknown as Record<string, unknown> };
    } catch (error) {
      this.logger_.warn(`Wompi: Failed to retrieve link ${idEnlace}: ${(error as Error).message}`);
      return { data: input.data ?? {} };
    }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (!idEnlace) {
      return { data: input.data ?? {} };
    }

    try {
      const sessionId = (input.data?.session_id as string) ?? "";
      const updatedEnlace = await this.client_.updatePaymentLink(idEnlace, {
        identificadorEnlaceComercio: sessionId,
        monto: Number(input.amount),
        nombreProducto: `Order ${sessionId}`,
      });

      return {
        data: {
          ...(updatedEnlace as unknown as Record<string, unknown>),
          session_id: sessionId,
          monto: Number(input.amount),
        },
      };
    } catch (error) {
      // Never swallow this: a link left at the previous amount would let the
      // customer pay an amount that no longer matches the payment session.
      this.logger_.error(`Wompi: Failed to update link ${idEnlace}: ${(error as Error).message}`);
      throw new MedusaError(
        MedusaErrorTypes.UNEXPECTED_STATE,
        `Failed to update Wompi payment link ${idEnlace}: ${(error as Error).message}`
      );
    }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    const idEnlace = input.data?.idEnlace as number | undefined;

    if (idEnlace) {
      try {
        await this.client_.deactivatePaymentLink(idEnlace);
      } catch (error) {
        this.logger_.warn(`Wompi: Failed to deactivate link ${idEnlace}: ${(error as Error).message}`);
      }
    }

    return {};
  }

  /**
   * Webhook listener: /hooks/payment/wompi_wompi
   * Validates HMAC-SHA256 signature from the `wompi_hash` header,
   * then maps the transaction result to a Medusa payment action.
   */
  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    this.validateWebhookSignature(payload);

    const webhookData = payload.data as unknown as WompiWebhookPayload;

    try {
      if (webhookData.ResultadoTransaccion === "ExitosaAprobada") {
        if (this.options_.sandbox === false && webhookData.EsProductiva !== true) {
          this.logger_.warn(
            `Wompi webhook: ignoring test transaction ${webhookData.IdTransaccion} because sandbox is disabled`
          );
          return { action: PaymentActions.NOT_SUPPORTED };
        }

        const sessionId = webhookData.EnlacePago?.IdentificadorEnlaceComercio ?? "";

        if (!sessionId) {
          this.logger_.warn("Wompi webhook: missing IdentificadorEnlaceComercio, cannot match payment session");
          return { action: PaymentActions.NOT_SUPPORTED };
        }

        return {
          action: PaymentActions.SUCCESSFUL,
          data: { session_id: sessionId, amount: webhookData.Monto },
        };
      }

      this.logger_.info(
        `Wompi webhook: tx ${webhookData.IdTransaccion} result: ${webhookData.ResultadoTransaccion}`
      );
      return { action: PaymentActions.NOT_SUPPORTED };
    } catch (error) {
      this.logger_.error(`Wompi webhook failed: ${(error as Error).message}`);
      return { action: PaymentActions.FAILED };
    }
  }

  protected validateWebhookSignature(data: ProviderWebhookPayload["payload"]): void {
    const secret = this.options_.apiSecret;
    if (!secret) {
      this.logger_.warn("Wompi: no apiSecret configured, skipping webhook signature validation");
      return;
    }

    const headers = data.headers ?? {};
    const headerValue = headers["wompi_hash"] ?? headers["Wompi_Hash"] ?? headers["WOMPI_HASH"];
    const receivedHash = (Array.isArray(headerValue) ? headerValue[0] : headerValue) as string | undefined;

    if (!receivedHash || !isString(receivedHash)) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Missing wompi_hash header");
    }

    const computed = createHmac("sha256", secret).update(this.getWebhookRawBody(data)).digest();
    const received = Buffer.from(receivedHash.trim(), "hex");

    if (received.length !== computed.length || !timingSafeEqual(received, computed)) {
      this.logger_.warn("Wompi webhook: wompi_hash does not match the HMAC of the request body");
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, "Invalid Wompi webhook signature");
    }
  }

  /**
   * Wompi signs the exact bytes it sent, so the HMAC must be computed over the
   * raw body. Medusa hands it over as a Buffer, which becomes
   * `{ type: "Buffer", data: number[] }` once the event went through a
   * serializing event bus (e.g. Redis). Re-serializing the parsed body is only
   * a last resort: it is not guaranteed to be byte-identical.
   */
  private getWebhookRawBody(data: ProviderWebhookPayload["payload"]): string | Buffer {
    const raw = data.rawData as unknown;

    if (isString(raw) || Buffer.isBuffer(raw)) {
      return raw;
    }

    if (raw instanceof Uint8Array) {
      return Buffer.from(raw);
    }

    const serialized = raw as { type?: unknown; data?: unknown } | null | undefined;
    if (serialized?.type === "Buffer" && Array.isArray(serialized.data)) {
      return Buffer.from(serialized.data as number[]);
    }

    this.logger_.warn("Wompi webhook: raw body unavailable, validating against the re-serialized payload");
    return JSON.stringify(data.data);
  }

  /** Used by the create-payment-link workflow step */
  async createPaymentLink(input: { paymentSessionId: string; amount: number; productName?: string }) {
    const formaPago = this.getDefaultFormaPago();
    return this.client_.createPaymentLink({
      identificadorEnlaceComercio: input.paymentSessionId,
      monto: input.amount,
      nombreProducto: input.productName ?? `Order ${input.paymentSessionId}`,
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
    });
  }
}

export default WompiProviderService;
