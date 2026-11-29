import { parseAmount } from "./validation";

export const WOMPI_PROVIDER_ID = "pp_wompi_wompi";

/** Statuses in which a session may still receive a (new) payment link. */
const LINKABLE_STATUSES = ["pending", "requires_more"];

export type LinkableSession = {
  provider_id?: unknown;
  status?: unknown;
  amount?: unknown;
};

/**
 * The store route accepts any payment session id, so before a Wompi link is
 * created and written onto the session it must be a Wompi session that has not
 * been paid. Otherwise the route could overwrite another provider's session
 * data or replace the link of a session that is already authorized.
 *
 * Returns the reason the link must not be created, or undefined when it may.
 */
export const getLinkCreationError = (session: LinkableSession | null | undefined): string | undefined => {
  if (!session || typeof session !== "object") {
    return "Payment session not found";
  }

  if (session.provider_id !== WOMPI_PROVIDER_ID) {
    return "Payment session does not belong to the Wompi payment provider";
  }

  if (typeof session.status !== "string" || !LINKABLE_STATUSES.includes(session.status)) {
    return "Payment session can no longer receive a payment link";
  }

  if (parseAmount(session.amount) === undefined) {
    return "Invalid payment amount. Wompi requires at least $0.01.";
  }

  return undefined;
};
