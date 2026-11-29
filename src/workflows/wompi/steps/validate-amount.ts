import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk";
import { MedusaError, MedusaErrorTypes } from "@medusajs/framework/utils";
import { getLinkCreationError, LinkableSession } from "../../../lib/payment-session-guard";

export type ValidateAmountStepInput = {
  medusaAmount: number;
  providerId?: string;
  status?: string;
};

export const validateAmountStep = createStep<ValidateAmountStepInput, void, undefined>(
  "validate-wompi-amount",
  async ({ medusaAmount, providerId, status }) => {
    const session: LinkableSession = { amount: medusaAmount, provider_id: providerId, status };
    const error = getLinkCreationError(session);

    if (error) {
      throw new MedusaError(MedusaErrorTypes.INVALID_DATA, error);
    }

    return new StepResponse();
  }
);
