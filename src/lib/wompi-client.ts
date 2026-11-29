import {
  WompiOptions,
  WompiAuthResponse,
  WompiApiError,
  WompiPagedList,
  CrearEnlaceDto,
  CrearEnlacePagoOutput,
  EnlacePagoOutput,
  EditarEnlaceDto,
  DetalleTransaccionCompraOutput,
  TokenizarTarjetaDto,
  TokenizarTarjetaOutput,
  CreditCardTokenOutput,
  CrearEnlacePagoRecurrenteDto,
  CrearEnlacePagoRecurrenteOutput,
  EnlacesPagoRecurrenteOutput,
  EditarEnlacePagoRecurrenteDto,
  AplicativoOutput,
  TransaccionCompraOutput,
  SuscripcionEnlacePagoRecurrenteOutput,
  ListarEnlacesPagoParams,
  ListarTransaccionesParams,
  ListarEnlacesPagoRecurrenteParams,
  ListarSuscripcionesParams,
} from "../types";
import { isEnlaceId, isPathSafeId, isPlainObject } from "./validation";

const API_BASE_URL = "https://api.wompi.sv";
const AUTH_URL = "https://id.wompi.sv/connect/token";
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const MAX_TOKEN_LIFETIME_S = 24 * 60 * 60;
const REQUEST_TIMEOUT_MS = 30_000;

export class WompiClientError extends Error {
  public status: number;
  public apiError?: WompiApiError;

  constructor(message: string, status: number, apiError?: WompiApiError) {
    super(message);
    this.name = "WompiClientError";
    this.status = status;
    this.apiError = apiError;
  }
}

export class WompiClient {
  private clientId: string;
  private clientSecret: string;
  private accessToken: string | null = null;
  private tokenExpiresAt: number = 0;

  constructor(options: WompiOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
  }

  /** Removes credentials from text that ends up in error messages and logs. */
  private redact(text: string): string {
    let redacted = text;
    for (const secret of [this.clientSecret, this.accessToken]) {
      if (secret) {
        redacted = redacted.split(secret).join("[REDACTED]");
      }
    }
    return redacted;
  }

  /** Enlace ids are integers; refusing anything else keeps them out of the URL path. */
  private enlacePath(id: number, suffix = ""): string {
    if (!isEnlaceId(id)) {
      throw new WompiClientError("Invalid Wompi enlace id", 0);
    }
    return `/EnlacePago/${id}${suffix}`;
  }

  /** String ids must be a single, safe path segment. */
  private segment(id: string): string {
    if (!isPathSafeId(id)) {
      throw new WompiClientError("Invalid Wompi identifier", 0);
    }
    return encodeURIComponent(id);
  }

  private parseJson(text: string, context: string, status: number): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw new WompiClientError(`Wompi returned a non-JSON response [${context}]`, status);
    }
  }

  private async authenticate(): Promise<WompiAuthResponse> {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.clientId,
      client_secret: this.clientSecret,
      audience: "wompi_api",
    });

    const response = await fetch(AUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const text = await response.text();

    if (!response.ok) {
      throw new WompiClientError(
        `Wompi authentication failed: ${this.redact(text).slice(0, 500)}`,
        response.status
      );
    }

    const auth = this.parseJson(text, "authentication", response.status);

    if (!isPlainObject(auth) || typeof auth.access_token !== "string" || auth.access_token.length === 0) {
      throw new WompiClientError("Wompi authentication failed: no access token in response", response.status);
    }

    return auth as unknown as WompiAuthResponse;
  }

  private async ensureAuthenticated(): Promise<string> {
    const now = Date.now();

    if (this.accessToken && now < this.tokenExpiresAt) {
      return this.accessToken;
    }

    const auth = await this.authenticate();
    this.accessToken = auth.access_token;

    // A missing, non-numeric or absurd expires_in must not cache the token forever.
    const expiresIn =
      typeof auth.expires_in === "number" && Number.isFinite(auth.expires_in) && auth.expires_in > 0
        ? Math.min(auth.expires_in, MAX_TOKEN_LIFETIME_S)
        : 0;
    this.tokenExpiresAt = now + expiresIn * 1000 - TOKEN_REFRESH_BUFFER_MS;

    return this.accessToken;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const token = await this.ensureAuthenticated();

    const response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.status === 204) {
      return undefined as T;
    }

    const responseText = await response.text();

    if (!response.ok) {
      let apiError: WompiApiError | undefined;
      try {
        const parsed: unknown = JSON.parse(responseText);
        if (isPlainObject(parsed)) {
          apiError = parsed as WompiApiError;
        }
      } catch {
        // not JSON
      }

      const mensajes: unknown = apiError?.mensajes;
      const errorMessage = Array.isArray(mensajes) ? mensajes.map(String).join(", ") : responseText;
      throw new WompiClientError(
        `Wompi API error [${method} ${path}]: ${this.redact(errorMessage).slice(0, 500)}`,
        response.status,
        apiError
      );
    }

    if (!responseText) {
      return undefined as T;
    }

    return this.parseJson(responseText, `${method} ${path}`, response.status) as T;
  }

  private buildQuery(params?: object): string {
    if (!params) {
      return "";
    }

    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) {
        continue;
      }
      if (Array.isArray(value)) {
        value.forEach((item) => search.append(key, String(item)));
      } else {
        search.append(key, String(value));
      }
    }

    const query = search.toString();
    return query ? `?${query}` : "";
  }

  // EnlacePago

  async listPaymentLinks(params?: ListarEnlacesPagoParams): Promise<WompiPagedList<EnlacePagoOutput>> {
    return this.request<WompiPagedList<EnlacePagoOutput>>("GET", `/EnlacePago${this.buildQuery(params)}`);
  }

  async createPaymentLink(data: CrearEnlaceDto): Promise<CrearEnlacePagoOutput> {
    return this.request<CrearEnlacePagoOutput>("POST", "/EnlacePago", data);
  }

  async getPaymentLink(id: number): Promise<EnlacePagoOutput> {
    return this.request<EnlacePagoOutput>("GET", this.enlacePath(id));
  }

  async updatePaymentLink(id: number, data: EditarEnlaceDto): Promise<EnlacePagoOutput> {
    return this.request<EnlacePagoOutput>("PUT", this.enlacePath(id), data);
  }

  async deactivatePaymentLink(id: number): Promise<EnlacePagoOutput> {
    return this.request<EnlacePagoOutput>("PUT", this.enlacePath(id, "/desactivar"));
  }

  async activatePaymentLink(id: number): Promise<EnlacePagoOutput> {
    return this.request<EnlacePagoOutput>("PUT", this.enlacePath(id, "/activar"));
  }

  // TransaccionCompra

  async listTransactions(
    params?: ListarTransaccionesParams
  ): Promise<WompiPagedList<TransaccionCompraOutput>> {
    return this.request<WompiPagedList<TransaccionCompraOutput>>(
      "GET",
      `/TransaccionCompra${this.buildQuery(params)}`
    );
  }

  async getTransaction(id: string): Promise<DetalleTransaccionCompraOutput> {
    return this.request<DetalleTransaccionCompraOutput>("GET", `/TransaccionCompra/${this.segment(id)}`);
  }

  // Tokenizacion

  async tokenizeCard(data: TokenizarTarjetaDto): Promise<TokenizarTarjetaOutput> {
    return this.request<TokenizarTarjetaOutput>("POST", "/Tokenizacion", data);
  }

  async getTokenizedCards(page = 1, pageSize = 10): Promise<WompiPagedList<CreditCardTokenOutput>> {
    return this.request<WompiPagedList<CreditCardTokenOutput>>(
      "GET",
      `/Tokenizacion${this.buildQuery({ Pagina: Number(page), CantidadPagina: Number(pageSize) })}`
    );
  }

  async deleteTokenizedCard(tokenId: string): Promise<void> {
    await this.request<void>("DELETE", `/Tokenizacion/${this.segment(tokenId)}`);
  }

  // EnlacePagoRecurrente

  async listRecurringLinks(
    params?: ListarEnlacesPagoRecurrenteParams
  ): Promise<WompiPagedList<EnlacesPagoRecurrenteOutput>> {
    return this.request<WompiPagedList<EnlacesPagoRecurrenteOutput>>(
      "GET",
      `/EnlacePagoRecurrente${this.buildQuery(params)}`
    );
  }

  async getRecurringLinkSubscriptions(
    id: string,
    params?: ListarSuscripcionesParams
  ): Promise<SuscripcionEnlacePagoRecurrenteOutput[]> {
    return this.request<SuscripcionEnlacePagoRecurrenteOutput[]>(
      "GET",
      `/EnlacePagoRecurrente/${this.segment(id)}/suscripciones${this.buildQuery(params)}`
    );
  }

  async createRecurringLink(data: CrearEnlacePagoRecurrenteDto): Promise<CrearEnlacePagoRecurrenteOutput> {
    return this.request<CrearEnlacePagoRecurrenteOutput>("POST", "/EnlacePagoRecurrente", data);
  }

  async getRecurringLink(id: string): Promise<EnlacesPagoRecurrenteOutput> {
    return this.request<EnlacesPagoRecurrenteOutput>("GET", `/EnlacePagoRecurrente/${this.segment(id)}`);
  }

  async updateRecurringLink(id: string, data: EditarEnlacePagoRecurrenteDto): Promise<EnlacesPagoRecurrenteOutput> {
    return this.request<EnlacesPagoRecurrenteOutput>("PUT", `/EnlacePagoRecurrente/${this.segment(id)}`, data);
  }

  async deactivateRecurringLink(id: string): Promise<EnlacesPagoRecurrenteOutput> {
    return this.request<EnlacesPagoRecurrenteOutput>("POST", `/EnlacePagoRecurrente/${this.segment(id)}`);
  }

  // Aplicativo

  async getBusinessInfo(): Promise<AplicativoOutput> {
    return this.request<AplicativoOutput>("GET", "/Aplicativo");
  }
}
