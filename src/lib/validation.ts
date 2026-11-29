
export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isEnlaceId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const isPathSafeId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  value !== "." &&
  value !== ".." &&
  !/[\/\\?#%\s\u0000-\u001f\u007f]/.test(value) &&
  !value.includes("..");

export const MIN_AMOUNT = 0.01;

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

export const positiveNumberOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export const toCents = (amount: number): number => Math.round(amount * 100);
