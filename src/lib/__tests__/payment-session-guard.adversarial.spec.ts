import { describe, expect, it } from "@jest/globals";
import { getLinkCreationError } from "../payment-session-guard";
import { isEnlaceId, isPathSafeId, parseAmount } from "../validation";

/**
 * POST /store/wompi/payment-link takes any payment session id from the caller.
 * These cases are sessions it must refuse to attach a Wompi link to.
 */
describe("adversarial: payment-link route session guard", () => {
  const ok = { provider_id: "pp_wompi_wompi", status: "pending", amount: 25 };

  it("allows an unpaid Wompi session", () => {
    expect(getLinkCreationError(ok)).toBeUndefined();
    expect(getLinkCreationError({ ...ok, status: "requires_more" })).toBeUndefined();
  });

  it.each([
    ["Stripe session", { ...ok, provider_id: "pp_stripe_stripe" }],
    ["system provider session", { ...ok, provider_id: "pp_system_default" }],
    ["look-alike provider id", { ...ok, provider_id: "pp_wompi_wompi_evil" }],
    ["prefix provider id", { ...ok, provider_id: "pp_wompi" }],
    ["provider id with different case", { ...ok, provider_id: "PP_WOMPI_WOMPI" }],
    ["provider id as array", { ...ok, provider_id: ["pp_wompi_wompi"] }],
    ["missing provider id", { status: "pending", amount: 25 }],
    ["already authorized session", { ...ok, status: "authorized" }],
    ["already captured session", { ...ok, status: "captured" }],
    ["canceled session", { ...ok, status: "canceled" }],
    ["session flagged for review after an underpayment", { ...ok, status: "error" }],
    ["session awaiting deferred authorization", { ...ok, status: "pending_authorization" }],
    ["missing status", { provider_id: "pp_wompi_wompi", amount: 25 }],
    ["zero amount", { ...ok, amount: 0 }],
    ["negative amount", { ...ok, amount: -5 }],
    ["NaN amount", { ...ok, amount: NaN }],
    ["null session", null],
    ["undefined session", undefined],
    ["session as string", "ps_123"],
  ])("refuses: %s", (_name, session) => {
    expect(getLinkCreationError(session as any)).toEqual(expect.any(String));
  });
});

describe("adversarial: input guards", () => {
  it("isEnlaceId only accepts positive safe integers", () => {
    for (const ok of [1, 42, 2 ** 31 - 1]) expect(isEnlaceId(ok)).toBe(true);
    for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "1", "1/x", null, undefined, {}, [1], true, 1n]) {
      expect(isEnlaceId(bad)).toBe(false);
    }
  });

  it("isPathSafeId refuses anything that could change the URL", () => {
    for (const ok of ["2bedafea-0924-49f0-927d-8c638e193990", "tx_1", "abc.def", "A1~x"]) {
      expect(isPathSafeId(ok)).toBe(true);
    }
    for (const bad of [
      "", ".", "..", "a/b", "a\\b", "a?b", "a#b", "a%2Fb", "a b", "a\nb", "a\tb", "a\u0000b", "../x", "x/..",
      "a..b", "x".repeat(201), 1, null, undefined, {}, ["a"],
    ]) {
      expect(isPathSafeId(bad)).toBe(false);
    }
  });

  it("parseAmount accepts Medusa amount shapes and nothing else", () => {
    expect(parseAmount(10)).toBe(10);
    expect(parseAmount("10.50")).toBe(10.5);
    expect(parseAmount({ numeric: 12.34 })).toBe(12.34);
    expect(parseAmount({ value: "7.25", precision: 20 })).toBe(7.25);

    for (const bad of [
      0, -1, 0.001, NaN, Infinity, -Infinity, "", " ", "ten", "1e3", "0x10", "10,50", "-5", "1 2", null, undefined,
      true, false, [], [10], {}, { numeric: "x" }, { value: {} }, () => 10,
    ]) {
      expect(parseAmount(bad)).toBeUndefined();
    }
  });
});
