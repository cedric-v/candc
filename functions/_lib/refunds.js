import { insertPaymentRecord, getPaymentsForReservation } from "./db.js";
import { isSumUpConfigured, refundTransaction } from "./sumup.js";

function toNumber(value) {
  const numeric = Number(value || 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function roundMoney(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function safeParseJson(value) {
  if (!value || typeof value !== "string") {
    return {};
  }

  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export const WC_REVOKED_REFUND_REASON = "wc_shower_access_revoked_by_host";

function sumAmounts(payments) {
  return payments.reduce((sum, payment) => sum + toNumber(payment.amount), 0);
}

// Ce que le client a réellement payé, moins ce qui lui a déjà été rendu (ou
// promis : `manual_refund_due`). `total_amount` ne suffit pas : après une
// modification dont le complément n'a jamais été payé, il est supérieur à
// l'argent encaissé.
export function getNetPaidAmount(payments) {
  const list = payments || [];
  const charges = list.filter(
    (payment) => ["initial", "adjustment"].includes(payment.type) && payment.status === "paid",
  );
  const refunds = list.filter((payment) => payment.type === "refund");
  return roundMoney(sumAmounts(charges) - sumAmounts(refunds));
}

// Montant à rendre quand le total d'un séjour baisse, plafonné à ce que le
// client a payé au-delà du nouveau total. L'accès WC révoqué puis remboursé
// reste compté dans les deux totaux : son remboursement n'entre pas en compte.
export function getRefundForLowerTotal(payments, previousTotal, nextTotal) {
  const relevant = (payments || []).filter(
    (payment) => safeParseJson(payment.raw_payload).reason !== WC_REVOKED_REFUND_REASON,
  );
  return Math.max(
    0,
    roundMoney(Math.min(previousTotal, getNetPaidAmount(relevant)) - nextTotal),
  );
}

export function buildAutomaticRefundPlan(payments, requestedAmount) {
  const targetAmount = roundMoney(requestedAmount);

  if (!(targetAmount > 0)) {
    return {
      requestedAmount: targetAmount,
      plannedAmount: 0,
      uncoveredAmount: 0,
      items: [],
      canFullyRefund: true,
    };
  }

  const refundedByPaymentReference = new Map();
  for (const payment of payments || []) {
    if (payment.type !== "refund") {
      continue;
    }

    const payload = safeParseJson(payment.raw_payload);
    const refundedPaymentReference = payload.refundedPaymentReference || null;
    const refundMode = payload.refundMode || null;

    if (!refundedPaymentReference || refundMode !== "automatic") {
      continue;
    }

    refundedByPaymentReference.set(
      refundedPaymentReference,
      roundMoney(
        (refundedByPaymentReference.get(refundedPaymentReference) || 0) + toNumber(payment.amount),
      ),
    );
  }

  const chargePayments = (payments || [])
    .filter(
      (payment) =>
        ["initial", "adjustment"].includes(payment.type) &&
        payment.status === "paid" &&
        payment.provider_payment_reference &&
        toNumber(payment.amount) > 0,
    )
    .sort((left, right) => {
      const leftTime = new Date(left.created_at).getTime();
      const rightTime = new Date(right.created_at).getTime();
      return rightTime - leftTime;
    });

  const items = [];
  let remaining = targetAmount;

  for (const chargePayment of chargePayments) {
    if (!(remaining > 0)) {
      break;
    }

    const alreadyRefunded = refundedByPaymentReference.get(chargePayment.provider_payment_reference) || 0;
    const availableAmount = roundMoney(toNumber(chargePayment.amount) - alreadyRefunded);

    if (!(availableAmount > 0)) {
      continue;
    }

    const refundAmount = roundMoney(Math.min(remaining, availableAmount));
    items.push({
      sourcePaymentId: chargePayment.id,
      providerPaymentReference: chargePayment.provider_payment_reference,
      checkoutId: chargePayment.provider_checkout_id || null,
      currency: chargePayment.currency,
      amount: refundAmount,
    });
    remaining = roundMoney(remaining - refundAmount);
  }

  return {
    requestedAmount: targetAmount,
    plannedAmount: roundMoney(targetAmount - remaining),
    uncoveredAmount: remaining,
    items,
    canFullyRefund: !(remaining > 0),
  };
}

export async function recordManualRefundDue(env, reservation, amount, reason, meta = {}) {
  await insertPaymentRecord(env, {
    reservationId: reservation.id,
    provider: "sumup",
    providerCheckoutId: null,
    providerPaymentReference: null,
    type: "refund",
    status: "manual_refund_due",
    amount: roundMoney(amount),
    currency: reservation.currency,
    rawPayload: {
      reason,
      refundMode: "manual",
      ...meta,
    },
  });

  return {
    mode: "manual",
    amount: roundMoney(amount),
  };
}

export async function attemptAutomaticRefund(env, reservation, amount, reason, meta = {}) {
  const targetAmount = roundMoney(amount);
  if (!(targetAmount > 0)) {
    return {
      mode: "none",
      amount: 0,
      remainingAmount: 0,
      fullyRefunded: true,
    };
  }

  if (!isSumUpConfigured(env)) {
    const manual = await recordManualRefundDue(env, reservation, targetAmount, reason, meta);
    return {
      ...manual,
      remainingAmount: targetAmount,
      fullyRefunded: false,
    };
  }

  const payments = await getPaymentsForReservation(env, reservation.id);
  const refundPlan = buildAutomaticRefundPlan(payments, targetAmount);

  if (!refundPlan.canFullyRefund) {
    const manual = await recordManualRefundDue(
      env,
      reservation,
      targetAmount,
      reason,
      {
        ...meta,
        refundPlan,
      },
    );

    return {
      ...manual,
      remainingAmount: targetAmount,
      fullyRefunded: false,
    };
  }

  let refundedAmount = 0;

  for (const item of refundPlan.items) {
    try {
      const refundResponse = await refundTransaction(env, item.providerPaymentReference, item.amount);
      refundedAmount = roundMoney(refundedAmount + item.amount);

      await insertPaymentRecord(env, {
        reservationId: reservation.id,
        provider: "sumup",
        providerCheckoutId: item.checkoutId,
        providerPaymentReference: item.providerPaymentReference,
        type: "refund",
        status: "refunded",
        amount: item.amount,
        currency: item.currency || reservation.currency,
        rawPayload: {
          reason,
          refundMode: "automatic",
          refundedPaymentReference: item.providerPaymentReference,
          sourcePaymentId: item.sourcePaymentId,
          sumUpResponse: refundResponse,
          ...meta,
        },
      });
    } catch (error) {
      const remainingAmount = roundMoney(targetAmount - refundedAmount);
      if (remainingAmount > 0) {
        await recordManualRefundDue(env, reservation, remainingAmount, reason, {
          ...meta,
          automaticRefundFailure: error.message,
          partialAutomaticRefundAmount: refundedAmount,
          refundPlan,
        });
      }

      return {
        mode: refundedAmount > 0 ? "partial_automatic_then_manual" : "manual",
        amount: refundedAmount,
        remainingAmount: remainingAmount > 0 ? remainingAmount : 0,
        fullyRefunded: false,
      };
    }
  }

  return {
    mode: "automatic",
    amount: refundedAmount,
    remainingAmount: 0,
    fullyRefunded: true,
  };
}
