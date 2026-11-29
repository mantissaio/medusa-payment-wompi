import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk";
import { MedusaError, MedusaErrorTypes, Modules } from "@medusajs/framework/utils";
import { PaymentSessionDTO } from "@medusajs/framework/types";
import WompiProviderService from "../../../providers/wompi/service";
import { WOMPI_PROVIDER_ID } from "../../../lib/payment-session-guard";

type CreatePaymentLinkStepInput = {
  paymentSessionId: string;
};

export const createPaymentLinkStep = createStep<CreatePaymentLinkStepInput, PaymentSessionDTO, undefined>(
  "create-wompi-payment-link",
  async ({ paymentSessionId }, { container }) => {
    const wompiProvider = container
      .resolve("payment")
      //@ts-ignore
      .paymentProviderService_.retrieveProvider(WOMPI_PROVIDER_ID) as WompiProviderService;

    const paymentModuleService = container.resolve(Modules.PAYMENT);

    const paymentSession = await paymentModuleService.retrievePaymentSession(paymentSessionId, {
      select: ["id", "amount", "currency_code", "data", "status", "provider_id"],
    });

    if (!paymentSession) {
      throw new MedusaError(MedusaErrorTypes.NOT_FOUND, `Payment session ${paymentSessionId} not found`);
    }

    const link = await wompiProvider.resolvePaymentLink({
      paymentSessionId,
      amount: paymentSession.amount,
      data: paymentSession.data,
    });

    if (link.inSync) {
      return new StepResponse({ ...paymentSession, data: link.data } as PaymentSessionDTO);
    }

    const updatedSession = await paymentModuleService.updatePaymentSession({
      id: paymentSessionId,
      amount: paymentSession.amount,
      currency_code: paymentSession.currency_code,
      data: link.data,
    });

    return new StepResponse(updatedSession);
  }
);
