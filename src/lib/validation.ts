/**
 * Input guards shared by the provider and the HTTP client. Payment session data
 * is partly client-controlled (Medusa merges the `data` sent by the storefront
 * into the session), and Wompi responses arrive over the network, so neither is
 * trusted to have the documented shape.
 */

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Enlace ids are positive integers; anything else must never reach a URL. */
export const isEnlaceId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A string that is safe to use as a single URL path segment. */
export const isPathSafeId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  value !== "." &&
  value !== ".." &&
  // eslint-disable-next-line no-control-regex
  !/[\/\\?#%\s\u0000-\u001f\u007f]/.test(value) &&
  !value.includes("..");

export const MIN_AMOUNT = 0.01;

/**
 * Normalizes a Medusa amount (number, numeric string or BigNumber) to a number.
 * Returns undefined unless it is finite and at least one cent.
 */
export const parseAmount = (value: unknown): number | undefined => {
  let candidate: unknown = value;

  if (isPlainObject(value)) {
    const big = value as { numeric?: unknown; value?: unknown };
    candidate = big.numeric ?? big.value;
  }

  if (typeof candidate === "string") {
    if (!/^\s*\d+(\.\d+)?\s*$/.test(candidate)) {
      return undefined;
    }
    candidate = Number(candidate);
  }

  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < MIN_AMOUNT) {
    return undefined;
  }

  return candidate;
};

/** A finite, strictly positive number as returned by Wompi; otherwise 0. */
export const positiveNumberOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export const toCents = (amount: number): number => Math.round(amount * 100);
