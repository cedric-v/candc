import { buildQuote } from "../../../_lib/pricing.js";
import { getManageText } from "../../../_lib/manage-i18n.js";
import {
  cancelReservation,
  getAvailabilityConflictsExcludingReservation,
  getPaymentsForReservation,
  getReservationForManageToken,
  getUnitByCode,
  insertPaymentRecord,
  insertSyncLog,
  renewPendingPaymentHold,
  updateReservationAndCalendarStatus,
  updateReservationBookingDetails,
} from "../../../_lib/db.js";
import { isArrivalWithin48Hours } from "../../../_lib/date.js";
import { getConfig } from "../../../_lib/env.js";
import { badRequest, conflict, json, notFound, serverError } from "../../../_lib/http.js";
import { dropUnpaidChange, sendReservationEmail, sendReservationNtfy, syncReservationToGoogleCalendar } from "../../../_lib/booking-ops.js";
import { attemptAutomaticRefund, getNetPaidAmount, getRefundForLowerTotal } from "../../../_lib/refunds.js";
import { generateOpaqueToken, sha256Hex } from "../../../_lib/security.js";
import { isSecureRequest, setManageTokenCookie } from "../../../_lib/cookies.js";
import { createHostedCheckout, isSumUpConfigured } from "../../../_lib/sumup.js";
import { normalizeBookingInput, validateBookingInput } from "../../../_lib/validation.js";
import { findLiveExternalConflicts, reportLiveOtaCheck } from "../../../_lib/ota-availability.js";
import {
  reconcileSumupPayments,
  reservationMayAwaitSumupConfirmation,
} from "../../../_lib/payment-reconciliation.js";

// Seuls les séjours déjà payés peuvent être modifiés en ligne. Sans cette
// règle côté serveur, « modifier » une réservation expirée la confirmait sans
// paiement, et répéter une modification dont le complément est en attente la
// validait sans le complément.
const SELF_MANAGED_STATUSES = ["confirmed", "modified", "refund_due", "pending_refund"];

// Annulation gratuite, et donc toute baisse de prix : tarif flexible, à plus de
// 48 h de l'arrivée.
function isRefundable(reservation, env) {
  const isFlexible = ["flexible_48h", "flexible_24h"].includes(reservation.refundable_policy_type);
  return (
    isFlexible &&
    !isArrivalWithin48Hours(
      reservation.check_in_date,
      reservation.check_in_start_time,
      getConfig(env).timeZone,
    )
  );
}

function toManageResponse(reservation, env) {
  const t = getManageText(reservation.locale);
  const paymentPending =
    reservation.status === "pending_payment" ||
    (reservation.status === "cancelled" && reservation.payment_status !== "paid") ||
    reservation.status === "payment_setup_failed" ||
    reservation.status === "payment_expired";
  const canResumePayment = paymentPending;

  const notices = [];
  if (paymentPending) {
    notices.push(
      reservation.status === "payment_expired" ? t.noticePaymentExpired : t.noticeWaitingPayment,
    );
  }
  if (reservation.status === "pending_refund" || reservation.status === "conflict_refund_due") {
    notices.push(t.noticeRefundProcessing);
  }
  if (reservation.payment_status === "refunded") {
    notices.push(t.noticeRefundRecorded);
  }

  return {
    reservation: {
      id: reservation.id,
      publicReference: reservation.public_reference,
      unitCode: reservation.unit_code,
      unitDisplayName: reservation.unit_display_name,
      unitType: reservation.unit_type,
      locale: reservation.locale,
      status: reservation.status,
      paymentStatus: reservation.payment_status || null,
      guestFirstName: reservation.guest_first_name,
      guestLastName: reservation.guest_last_name,
      guestEmail: reservation.guest_email,
      guestPhone: reservation.guest_phone || "",
      vehicleType: reservation.vehicle_type || "",
      vehicleLengthM: reservation.vehicle_length_m,
      adults: reservation.adults,
      children: reservation.children,
      infants: reservation.infants || 0,
      remarks: reservation.remarks || "",
      checkInDate: reservation.check_in_date,
      checkOutDate: reservation.check_out_date,
      checkInStartTime: reservation.check_in_start_time,
      checkInEndTime: reservation.check_in_end_time,
      checkOutTime: reservation.check_out_time,
      wcShowerRequested: Boolean(reservation.wc_shower_requested),
      refundablePolicyType: reservation.refundable_policy_type,
      totalAmount: Number(reservation.total_amount),
      currency: reservation.currency,
    },
    permissions: {
      canUpdate: SELF_MANAGED_STATUSES.includes(reservation.status),
      canCancel:
        reservation.status !== "cancelled" &&
        (reservation.status === "pending_payment" || isRefundable(reservation, env)),
      paymentPending,
      canResumePayment,
    },
    notices,
  };
}

async function resolveReservation(env, token) {
  const tokenHash = await sha256Hex(token);
  return getReservationForManageToken(env, tokenHash);
}

// Relit le statut réel du checkout chez SumUp quand le webhook n'a pas mis la
// réservation à jour. Sans cela le client dont le paiement est encaissé voit
// « paiement en attente » (ou « réservation expirée ») et peut payer une
// seconde fois via « payer maintenant » (incident 24.11.2026).
// Best-effort : une erreur SumUp/D1 ne doit jamais casser la page.
async function refreshPaymentStateIfNeeded(env, token, reservation) {
  if (!reservationMayAwaitSumupConfirmation(reservation)) {
    return reservation;
  }

  try {
    const reconciled = await reconcileSumupPayments(env, { reservationId: reservation.id });

    if (reconciled.confirmed > 0 || reconciled.conflicts.length > 0) {
      return (await resolveReservation(env, token)) || reservation;
    }
  } catch (error) {
    console.error("Payment reconciliation for the manage page failed:", error);
  }

  return reservation;
}

// Sans page de paiement, la modification ne pourra pas être réglée : le séjour
// d'origine est rétabli tout de suite, sans attendre l'expiration du délai.
async function createSupplementCheckout(env, reservationId, payload) {
  try {
    return await createHostedCheckout(env, payload);
  } catch (error) {
    await dropUnpaidChange(env, reservationId, "payment page could not be created");
    throw error;
  }
}

function buildEditablePayload(reservation, rawBody) {
  const normalized = normalizeBookingInput({
    unitCode: reservation.unit_code,
    locale: reservation.locale,
    checkInDate: rawBody.checkInDate ?? reservation.check_in_date,
    checkOutDate: rawBody.checkOutDate ?? reservation.check_out_date,
    vehicleType: rawBody.vehicleType ?? reservation.vehicle_type,
    vehicleLengthM: rawBody.vehicleLengthM ?? reservation.vehicle_length_m,
    adults: rawBody.adults ?? reservation.adults,
    children: rawBody.children ?? reservation.children,
    infants: rawBody.infants ?? reservation.infants ?? 0,
    wcShowerRequested:
      rawBody.wcShowerRequested ?? Boolean(reservation.wc_shower_requested),
    nonRefundableSelected: reservation.refundable_policy_type === "non_refundable",
    remarks: rawBody.remarks ?? reservation.remarks ?? "",
    guestFirstName: reservation.guest_first_name,
    guestLastName: reservation.guest_last_name,
    guestEmail: reservation.guest_email,
    guestPhone: reservation.guest_phone || "",
    acceptedTerms: true,
  });

  return normalized;
}

export async function onRequestGet(context) {
  try {
    const initialReservation = await resolveReservation(context.env, context.params.token);

    if (!initialReservation) {
      return notFound("Unknown or expired booking link");
    }

    const reservation = await refreshPaymentStateIfNeeded(
      context.env,
      context.params.token,
      initialReservation,
    );

    return json(toManageResponse(reservation, context.env));
  } catch (error) {
    console.error("Failed to load reservation:", error);
    return serverError("Failed to load reservation");
  }
}

export async function onRequestPost(context) {
  try {
    const reservation = await resolveReservation(context.env, context.params.token);

    if (!reservation) {
      return notFound("Unknown or expired booking link");
    }

    const body = await context.request.json();
    const action = body?.action;

    if (!action) {
      return badRequest("action is required");
    }

    if (action === "cancel") {
      if (reservation.status === "cancelled") {
        return badRequest("Reservation is already cancelled");
      }

      if (reservation.status !== "pending_payment" && !isRefundable(reservation, context.env)) {
        return badRequest("This reservation is no longer eligible for self-service cancellation");
      }

      let cancellationRefund = null;

      if (reservation.status !== "pending_payment") {
        const payments = await getPaymentsForReservation(context.env, reservation.id);
        const refundAmount = Math.min(
          Number(reservation.total_amount || 0),
          getNetPaidAmount(payments),
        );

        if (refundAmount > 0) {
          cancellationRefund = await attemptAutomaticRefund(
            context.env,
            reservation,
            refundAmount,
            "customer_self_service_cancellation",
          );
        }
      }

      await cancelReservation(context.env, reservation.id);

      // Le journal est la seule trace durable d'une annulation cliente : sans
      // lui il ne reste que `reservations.status` (l'e-mail peut avoir échoué).
      try {
        await insertSyncLog(context.env, {
          unitId: reservation.unit_id || null,
          syncType: "reservation_cancelled",
          status:
            cancellationRefund && !cancellationRefund.fullyRefunded ? "warning" : "success",
          message:
            `Reservation ${reservation.public_reference} cancelled by the customer ` +
            `(${reservation.check_in_date} → ${reservation.check_out_date})` +
            (cancellationRefund
              ? `, refund ${cancellationRefund.mode} (${cancellationRefund.amount} ${reservation.currency})`
              : ", no charge to refund"),
          payloadSummary: {
            reservationId: reservation.id,
            actor: "customer",
            previousStatus: reservation.status,
            previousCheckInDate: reservation.check_in_date,
            previousCheckOutDate: reservation.check_out_date,
            previousTotal: Number(reservation.total_amount || 0),
            refund: cancellationRefund,
          },
        });
      } catch (error) {
        console.error("Cancellation history log failed:", error);
      }
      try {
        await sendReservationEmail(context.env, reservation.id, "booking_cancellation");
      } catch {
        // Email failures should not block cancellation.
      }
      try {
        await sendReservationNtfy(context.env, reservation.id, "cancellation");
      } catch {
        // ntfy failures should not block cancellation.
      }
      try {
        await syncReservationToGoogleCalendar(context.env, reservation.id);
      } catch {
        // Calendar sync failures should not block cancellation.
      }

      return json({
        ok: true,
        action: "cancel",
        status: "cancelled",
      });
    }

    if (action === "resume_payment") {
      // Le statut réel est relu chez SumUp AVANT de créer un nouveau checkout :
      // un client déjà encaissé (webhook perdu) ne doit jamais payer deux fois.
      const settledReservation = await refreshPaymentStateIfNeeded(
        context.env,
        context.params.token,
        reservation,
      );

      if (settledReservation.status !== reservation.status) {
        return json({
          ok: true,
          action: "resume_payment",
          // `settled` : le front recharge la page au lieu de demander un
          // paiement qui n'a plus lieu d'être.
          settled: true,
          status: settledReservation.status,
          payment: {
            provider: "sumup",
            status: settledReservation.payment_status || "paid",
          },
        });
      }

      const canResumePayment =
        reservation.status === "pending_payment" ||
        reservation.status === "payment_setup_failed" ||
        reservation.status === "payment_expired" ||
        (reservation.status === "cancelled" && reservation.payment_status !== "paid");

      if (!canResumePayment) {
        return badRequest("This reservation no longer needs an initial payment");
      }

      const unit = await getUnitByCode(context.env, reservation.unit_code);

      if (!unit) {
        return badRequest("Unknown unit");
      }

      // Revérification de la disponibilité avant de relancer un checkout :
      // le hold d'origine a pu expirer et les dates être reprises par un
      // autre client. On ne laisse pas payer pour une confirmation impossible.
      const conflicts = await getAvailabilityConflictsExcludingReservation(
        context.env,
        unit.id,
        reservation.check_in_date,
        reservation.check_out_date,
        reservation.id,
      );

      if (conflicts.length > 0) {
        const t = getManageText(reservation.locale);
        return conflict(t.datesNoLongerAvailable, conflicts);
      }

      const liveChecks = await findLiveExternalConflicts(
        context.env,
        unit.code,
        reservation.check_in_date,
        reservation.check_out_date,
      );

      await reportLiveOtaCheck(context.env, {
        unitCode: unit.code,
        startDate: reservation.check_in_date,
        endDate: reservation.check_out_date,
        result: liveChecks,
      });

      if (liveChecks.conflicts.length > 0) {
        const t = getManageText(reservation.locale);
        return conflict(t.datesNoLongerAvailable, liveChecks.conflicts);
      }

      if (!isSumUpConfigured(context.env)) {
        return json(
          {
            ok: false,
            action: "resume_payment",
            payment: {
              provider: "sumup",
              status: "configuration_required",
            },
          },
          { status: 200 },
        );
      }

      await updateReservationAndCalendarStatus(
        context.env,
        reservation.id,
        "pending_payment",
        "pending_payment",
      );
      // Réinitialise la fenêtre de hold : sans cela le bloc relancé serait
      // immédiatement considéré comme périmé par le job de libération.
      await renewPendingPaymentHold(context.env, reservation.id);

      const checkoutReference = `${reservation.public_reference}-RETRY-${generateOpaqueToken(6).slice(0, 6).toUpperCase()}`;
      const checkout = await createHostedCheckout(context.env, {
        amount: Number(reservation.total_amount),
        checkoutReference,
        currency: reservation.currency,
        description: `${unit.displayName} ${reservation.public_reference}`,
        redirectUrl: `${getConfig(context.env).publicBaseUrl}/booking/confirmation/?reference=${encodeURIComponent(reservation.public_reference)}`,
        // `return_url` (webhook) est imposé par createHostedCheckout.
      });

      await insertPaymentRecord(context.env, {
        reservationId: reservation.id,
        provider: "sumup",
        providerCheckoutId: checkout.id,
        providerPaymentReference: checkout.transaction_id || null,
        type: "initial",
        status: (checkout.status || "PENDING").toLowerCase(),
        amount: Number(reservation.total_amount),
        currency: reservation.currency,
        rawPayload: checkout,
      });

      // Trace de la relance : indispensable après un échec de carte (incident
      // 26.10.2026 — impossible de savoir si le client avait retenté).
      try {
        await insertSyncLog(context.env, {
          unitId: reservation.unit_id || null,
          syncType: "payment_resumed",
          status: "success",
          message:
            `${reservation.public_reference}: customer resumed payment ` +
            `("${reservation.status}" → pending_payment, ${reservation.total_amount} ${reservation.currency}, checkout ${checkout.id})`,
          payloadSummary: {
            reservationId: reservation.id,
            actor: "customer",
            previousStatus: reservation.status,
            amount: Number(reservation.total_amount),
            currency: reservation.currency,
            checkoutId: checkout.id,
          },
        });
      } catch (error) {
        console.error("Resume payment history log failed:", error);
      }

      const response = json({
        ok: true,
        action: "resume_payment",
        payment: {
          provider: "sumup",
          status: (checkout.status || "PENDING").toLowerCase(),
          checkoutId: checkout.id,
          hostedCheckoutUrl: checkout.hosted_checkout_url || null,
        },
      });
      setManageTokenCookie(response.headers, context.params.token, {
        secure: isSecureRequest(context.request),
      });
      return response;
    }

    if (reservation.status === "pending_payment") {
      return badRequest("Changes are disabled until the initial payment is completed");
    }

    if (!SELF_MANAGED_STATUSES.includes(reservation.status)) {
      return badRequest("This reservation cannot be changed online in its current state");
    }

    const unit = await getUnitByCode(context.env, reservation.unit_code);

    if (!unit) {
      return badRequest("Unknown unit");
    }

    const payload = buildEditablePayload(reservation, body);
    const errors = validateBookingInput(payload, {
      unit,
      timeZone: getConfig(context.env).timeZone,
    });

    if (errors.length > 0) {
      return badRequest("Invalid booking payload", errors);
    }

    // Contrôle DB uniquement : une réservation confirmée est déjà exportée vers
    // Booking.com, qui peut la refléter dans son propre flux. Une relecture OTA
    // en direct risquerait donc de détecter la réservation elle-même comme un
    // conflit. Les écarts OTA sont couverts à la création et au paiement, puis
    // signalés par le rapprochement post-import.
    const conflicts = await getAvailabilityConflictsExcludingReservation(
      context.env,
      unit.id,
      payload.checkInDate,
      payload.checkOutDate,
      reservation.id,
    );

    if (conflicts.length > 0) {
      return json(
        {
          error: "conflict",
          message: "Selected dates are no longer available",
          details: conflicts,
        },
        { status: 409 },
      );
    }

    const quote = await buildQuote(context.env, payload);
    const currentTotal = Number(reservation.total_amount || 0);
    const nextTotal = Number(quote.totalAmount || 0);
    const deltaAmount = Math.round((nextTotal - currentTotal + Number.EPSILON) * 100) / 100;

    // Même règle que l'annulation : raccourcir un séjour non remboursable ne
    // doit pas permettre d'en récupérer le prix.
    if (deltaAmount < 0 && !isRefundable(reservation, context.env)) {
      return badRequest(getManageText(reservation.locale).priceReductionNotAllowed);
    }

    if (action === "quote") {
      return json({
        ok: true,
        action: "quote",
        currentTotal,
        nextTotal,
        deltaAmount,
        quote,
      });
    }

    if (action !== "update") {
      return badRequest("Unsupported action");
    }

    let reservationStatus = deltaAmount < 0 ? "refund_due" : "modified";
    let calendarBlockStatus = "confirmed";
    let payment = null;
    let refund = null;
    let refundOwed = 0;

    if (deltaAmount > 0) {
      reservationStatus = "pending_adjustment_payment";
      calendarBlockStatus = "pending_payment";
    }

    await updateReservationBookingDetails(context.env, reservation.id, {
      checkInDate: payload.checkInDate,
      checkOutDate: payload.checkOutDate,
      checkInStartTime: unit.checkInStartTime,
      checkInEndTime: unit.checkInEndTime,
      checkOutTime: unit.checkOutTime,
      adults: payload.adults,
      children: payload.children,
      infants: payload.infants,
      vehicleType: payload.vehicleType,
      vehicleLengthM: payload.vehicleLengthM,
      remarks: payload.remarks,
      wcShowerRequested: payload.wcShowerRequested,
      refundablePolicyType: quote.refundablePolicyType,
      arrivalLessThan24h: quote.arrivalLessThan24h,
      baseRateSnapshot: quote.nightlyRates,
      baseAmount: quote.baseAmount,
      touristTaxAmount: quote.touristTaxAmount,
      optionsAmount: quote.optionsAmount,
      guestSurchargeAmount: quote.guestSurchargeAmount,
      longStayDiscountAmount: quote.longStayDiscountAmount,
      nonRefundableDiscountAmount: quote.nonRefundableDiscountAmount,
      weeklyStayDiscountAmount: quote.weeklyStayDiscountAmount,
      paymentFeeAmount: quote.paymentFeeAmount,
      totalAmount: quote.totalAmount,
      status: reservationStatus,
      calendarBlockStatus,
    });

    if (deltaAmount > 0) {
      // Sans cela le hold garde l'âge de la réservation d'origine : il serait
      // aussitôt périmé et les dates de ce séjour redeviendraient réservables.
      await renewPendingPaymentHold(context.env, reservation.id);

      if (isSumUpConfigured(context.env)) {
        const checkoutReference = `${reservation.public_reference}-ADJ-${generateOpaqueToken(6).slice(0, 6).toUpperCase()}`;
        const checkout = await createSupplementCheckout(context.env, reservation.id, {
          amount: deltaAmount,
          checkoutReference,
          currency: quote.currency,
          description: `${unit.displayName} adjustment ${reservation.public_reference}`,
          redirectUrl: `${getConfig(context.env).publicBaseUrl}/booking/manage/${context.params.token}`,
          // `return_url` (webhook) est imposé par createHostedCheckout.
        });

        await insertPaymentRecord(context.env, {
          reservationId: reservation.id,
          provider: "sumup",
          providerCheckoutId: checkout.id,
          providerPaymentReference: checkout.transaction_id || null,
          type: "adjustment",
          status: (checkout.status || "PENDING").toLowerCase(),
          amount: deltaAmount,
          currency: quote.currency,
          rawPayload: checkout,
        });

        payment = {
          provider: "sumup",
          checkoutId: checkout.id,
          hostedCheckoutUrl: checkout.hosted_checkout_url || null,
          status: (checkout.status || "PENDING").toLowerCase(),
        };
      } else {
        payment = {
          provider: "sumup",
          status: "configuration_required",
        };
      }
    } else if (deltaAmount < 0) {
      const payments = await getPaymentsForReservation(context.env, reservation.id);
      refundOwed = getRefundForLowerTotal(payments, currentTotal, nextTotal);
      refund = await attemptAutomaticRefund(
        context.env,
        reservation,
        refundOwed,
        "customer_self_service_modification",
        {
          previousTotal: currentTotal,
          nextTotal,
        },
      );

      if (refund.fullyRefunded) {
        reservationStatus = "modified";
      } else {
        reservationStatus = refund.mode === "automatic" ? "modified" : "pending_refund";
      }

      await updateReservationAndCalendarStatus(
        context.env,
        reservation.id,
        reservationStatus,
        "confirmed",
      );
    }

    try {
      await sendReservationEmail(context.env, reservation.id, "booking_modification", {
        deltaAmount: deltaAmount > 0 ? deltaAmount : 0 - refundOwed,
        manageToken: context.params.token,
      });
    } catch {
      // Email failures should not block customer updates.
    }
    try {
      await sendReservationNtfy(context.env, reservation.id, "modification", { deltaAmount });
    } catch {
      // ntfy failures should not block customer updates.
    }
    try {
      await syncReservationToGoogleCalendar(context.env, reservation.id);
    } catch {
      // Calendar sync failures should not block customer updates.
    }

    // Changement de dates / d'options demandé par le client : sans cette
    // entrée, l'ancienne date de départ n'existe plus nulle part (la table
    // reservations ne conserve que l'état courant).
    try {
      await insertSyncLog(context.env, {
        unitId: reservation.unit_id || null,
        syncType: "reservation_updated",
        status: reservationStatus === "pending_refund" ? "warning" : "success",
        message:
          `Reservation ${reservation.public_reference} modified by the customer: ` +
          `stay ${reservation.check_in_date} → ${reservation.check_out_date} becomes ` +
          `${payload.checkInDate} → ${payload.checkOutDate}, ` +
          `total ${currentTotal} → ${nextTotal} ${quote.currency} (${deltaAmount >= 0 ? "+" : ""}${deltaAmount})`,
        payloadSummary: {
          reservationId: reservation.id,
          actor: "customer",
          previousCheckInDate: reservation.check_in_date,
          previousCheckOutDate: reservation.check_out_date,
          newCheckInDate: payload.checkInDate,
          newCheckOutDate: payload.checkOutDate,
          previousTotal: currentTotal,
          nextTotal,
          deltaAmount,
          previousStatus: reservation.status,
          newStatus: reservationStatus,
          refund,
          payment: payment ? { provider: payment.provider, status: payment.status } : null,
        },
      });
    } catch (error) {
      console.error("Modification history log failed:", error);
    }

    return json({
      ok: true,
      action: "update",
      currentTotal,
      nextTotal,
      deltaAmount,
      reservationStatus,
      quote,
      payment,
      refund,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return badRequest("Request body must be valid JSON");
    }

    console.error("Failed to manage reservation:", error);
    return serverError("Failed to manage reservation");
  }
}
