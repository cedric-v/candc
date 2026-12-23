import {
  createManageToken,
  getExpiringPendingPaymentReservations,
  getReservationForCalendarSync,
  getReservationForEmail,
  hasSuccessfulEmailLog,
  hasSuccessfulEmailLogForDate,
  insertEmailLog,
  insertSyncLog,
  releaseExpiredPendingPayments,
  restorePreviousStay,
  updateReservationGoogleCalendarEventId,
} from "./db.js";
import { getCurrentIsoDateInZone, getCurrentTimePartsInZone } from "./date.js";
import { getConfig } from "./env.js";
import { isEmailConfigured, sendTransactionalEmail } from "./email.js";
import { isGoogleCalendarConfigured, upsertReservationEvent } from "./google-calendar.js";
import { isNtfyConfigured, sendNtfyNotification } from "./ntfy.js";
import { checkSumupWebhookDelivery, reconcileSumupPayments } from "./payment-reconciliation.js";

// Réservations créées par les vérifications automatiques (npm run
// check:payment, funnel_check) : marquées par la remarque [smoke-test].
// Aucun e-mail/notification ne doit partir pour elles.
function isSmokeTestReservation(reservation) {
  return (
    typeof reservation.remarks === "string" &&
    reservation.remarks.includes("[smoke-test]")
  );
}

export async function syncReservationToGoogleCalendar(env, reservationId) {
  if (!isGoogleCalendarConfigured(env)) {
    return { ok: false, reason: "google_calendar_not_configured" };
  }

  const reservation = await getReservationForCalendarSync(env, reservationId);

  if (!reservation) {
    return { ok: false, reason: "reservation_not_found" };
  }

  const event = await upsertReservationEvent(env, reservation);
  await updateReservationGoogleCalendarEventId(env, reservation.id, event.id);
  await insertSyncLog(env, {
    unitId: reservation.unit_id || null,
    syncType: "google_calendar_sync",
    status: "success",
    message: `Synced reservation ${reservation.public_reference} to Google Calendar`,
    payloadSummary: {
      reservationId: reservation.id,
      googleEventId: event.id,
    },
  });

  return { ok: true, eventId: event.id };
}

export async function sendReservationEmail(env, reservationId, emailType, options = {}) {
  const reservation = await getReservationForEmail(env, reservationId);

  if (!reservation) {
    throw new Error("reservation_not_found");
  }

  // Réservations de test (check-live-payment / fumée) : aucun e-mail ni
  // notification — ne pas consommer le quota Resend/ntfy ni polluer la
  // boîte admin (CC automatique).
  if (!options.force && isSmokeTestReservation(reservation)) {
    return { ok: true, skipped: true, reason: "smoke_test" };
  }

  const recipient = options.to || reservation.guest_email;

  if (!isEmailConfigured(env)) {
    await insertEmailLog(env, {
      reservationId,
      emailType,
      recipient,
      status: "skipped",
      providerMessageId: "email_not_configured",
    });
    return { ok: false, reason: "email_not_configured" };
  }

  if (options.dedupe) {
    const alreadySent = options.forDate
      ? await hasSuccessfulEmailLogForDate(env, reservationId, emailType, recipient, options.forDate)
      : await hasSuccessfulEmailLog(env, reservationId, emailType, recipient);

    if (alreadySent) {
      return { ok: true, skipped: true, reason: "already_sent" };
    }
  }

  // Résolution paresseuse du token de gestion : un token de renouvellement
  // n'est émis (et l'ancien lien révoqué en cas de rotation) que si l'e-mail
  // va réellement partir. Évite de révoquer un lien actif sans en livrer un
  // nouveau quand l'envoi est dédoublonné ou que la configuration e-mail
  // manque.
  const resolvedOptions =
    !options.manageToken && typeof options.manageTokenFactory === "function"
      ? { ...options, manageToken: await options.manageTokenFactory() }
      : options;

  try {
    const response = await sendTransactionalEmail(env, emailType, reservation, resolvedOptions);
    await insertEmailLog(env, {
      reservationId,
      emailType,
      recipient,
      status: "sent",
      providerMessageId: response.id || null,
    });
    return { ok: true, response };
  } catch (error) {
    await insertEmailLog(env, {
      reservationId,
      emailType,
      recipient,
      status: "failed",
      providerMessageId: error.message,
    });
    throw error;
  }
}

// Alerte e-mail dédiée à l'admin (ADMIN_NOTIFICATION_EMAIL) à la création
// d'une réservation : coordonnées complètes du voyageur, n° de pièce
// d'identité masqué (LPD / RGPD). Les réservations de test ([smoke-test])
// sont ignorées par `sendReservationEmail` (comportement par défaut).
export async function sendNewBookingAdminEmail(env, reservationId, options = {}) {
  const config = getConfig(env);
  return sendReservationEmail(env, reservationId, "admin_new_booking", {
    ...options,
    to: config.adminNotificationEmail,
    cc: false,
  });
}

export async function sendImmediateArrivalEmailIfNeeded(env, reservationId) {
  const config = getConfig(env);
  const reservation = await getReservationForEmail(env, reservationId);

  if (!reservation) {
    return { ok: false, reason: "reservation_not_found" };
  }

  if (!["confirmed", "modified", "refund_due", "pending_refund"].includes(reservation.status)) {
    return { ok: false, reason: "reservation_not_eligible" };
  }

  const today = getCurrentIsoDateInZone(config.timeZone);
  if (reservation.check_in_date !== today) {
    return { ok: false, reason: "not_same_day_arrival" };
  }

  const nowParts = getCurrentTimePartsInZone(config.timeZone);
  if (nowParts.hour < 8) {
    return { ok: false, reason: "before_arrival_email_window" };
  }

  const response = await sendReservationEmail(env, reservationId, "arrival_instructions", {
    // Pas de rotation : l'e-mail d'arrivée ne doit pas invalider le lien de
    // gestion déjà reçu (confirmation, relances). Voir la politique dans
    // AGENTS.md (« Management links ») : les e-mails automatiques ajoutent un
    // lien, seule une action explicite (admin / annulation) le révoque.
    manageTokenFactory: () => createManageToken(env, reservationId),
    dedupe: true,
    forDate: today,
  });

  return {
    ok: true,
    skipped: Boolean(response.skipped),
    reason: response.reason || null,
  };
}

export async function sendReservationNtfy(env, reservationId, eventType, options = {}) {
  if (!isNtfyConfigured(env)) {
    await insertSyncLog(env, {
      unitId: null,
      syncType: "ntfy_notification",
      status: "skipped",
      message: `ntfy_not_configured — ${eventType} not sent for ${reservationId}`,
    });
    return { ok: false, reason: "ntfy_not_configured" };
  }

  const reservation = await getReservationForEmail(env, reservationId);

  if (!reservation) {
    throw new Error("reservation_not_found");
  }

  // Réservations de test : ne pas consommer le quota journalier ntfy.sh ni
  // envoyer de push parasite à l'hôte.
  if (isSmokeTestReservation(reservation)) {
    return { ok: true, skipped: true, reason: "smoke_test" };
  }

  const unitLabel = reservation.unit_display_name || reservation.unit_code || reservation.unit_type || "reservation";
  const guestName =
    [reservation.guest_first_name, reservation.guest_last_name].filter(Boolean).join(" ") || "Guest";
  const dates = `${reservation.check_in_date} → ${reservation.check_out_date}`;
  const total = Number(reservation.total_amount || 0).toFixed(2);

  let title;
  let message;

  switch (eventType) {
    case "new_booking": {
      title = `New booking: ${reservation.public_reference}`;
      message = `${unitLabel} — ${guestName}\n${dates}\nTotal: CHF ${total}`;
      break;
    }
    case "cancellation": {
      title = `Cancelled: ${reservation.public_reference}`;
      message = `${unitLabel} — ${guestName}\n${dates}\nStatus: cancelled`;
      break;
    }
    case "modification": {
      const delta = options.deltaAmount != null ? `CHF ${Number(options.deltaAmount).toFixed(2)}` : "N/A";
      title = `Modified: ${reservation.public_reference}`;
      message = `${unitLabel} — ${guestName}\n${dates}\nDelta: ${delta}`;
      break;
    }
    case "payment_confirmed": {
      title = `Payment: ${reservation.public_reference}`;
      message = `${unitLabel} — ${guestName}\n${dates}\nStatus: confirmed, Total: CHF ${total}`;
      break;
    }
    default:
      throw new Error(`unknown_ntfy_event_type:${eventType}`);
  }

  try {
    await sendNtfyNotification(env, title, message, { tags: "reservation" });
    await insertSyncLog(env, {
      unitId: reservation.unit_id || null,
      syncType: "ntfy_notification",
      status: "success",
      message: `${eventType} notification sent for ${reservation.public_reference}`,
      payloadSummary: { reservationId, eventType },
    });
    return { ok: true };
  } catch (error) {
    await insertSyncLog(env, {
      unitId: reservation.unit_id || null,
      syncType: "ntfy_notification",
      status: "failed",
      message: error.message,
      payloadSummary: { reservationId, eventType },
    });
    throw error;
  }
}

export async function sendPaymentReminderEmail(env, reservationId) {
  const reservation = await getReservationForEmail(env, reservationId);

  if (!reservation) {
    throw new Error("reservation_not_found");
  }

  return sendReservationEmail(env, reservationId, "payment_reminder", {
    manageTokenFactory: () => createManageToken(env, reservationId),
    dedupe: true,
  });
}

export async function sendPaymentExpiredEmail(env, reservationId) {
  const reservation = await getReservationForEmail(env, reservationId);

  if (!reservation) {
    throw new Error("reservation_not_found");
  }

  return sendReservationEmail(env, reservationId, "payment_expired", {
    // PAS de rotation ici : l'expiration du hold ne doit pas invalider le lien
    // déjà reçu par le client (e-mail de confirmation, souvent le seul qu'il
    // retrouve dans sa boîte, et celui qu'il transmet au support). Un lien
    // révoqué renvoyait « Unknown or expired booking link » au lieu de la page
    // « payer maintenant ». L'ancien lien reste sûr : `resume_payment` et
    // `update` revérifient la disponibilité avant toute action.
    manageTokenFactory: () => createManageToken(env, reservationId),
    dedupe: true,
  });
}

// Une modification dont le complément n'est pas payé n'est pas acquise
// (CGV §5) : rétablit le séjour d'origine, l'inscrit au journal et prévient le
// client (hôte en copie). E-mail et agenda ne bloquent jamais.
export async function dropUnpaidChange(env, reservationId, reason) {
  const restored = await restorePreviousStay(env, reservationId);

  if (!restored) {
    return false;
  }

  const { current, previous } = restored;
  await insertSyncLog(env, {
    unitId: current.unit_id || null,
    syncType: "unpaid_change_dropped",
    status: "warning",
    message:
      `Change of ${current.public_reference} dropped (${reason}): ` +
      `stay ${current.check_in_date} → ${current.check_out_date} back to ` +
      `${previous.check_in_date} → ${previous.check_out_date}`,
    payloadSummary: {
      reservationId,
      reason,
      previousCheckInDate: current.check_in_date,
      previousCheckOutDate: current.check_out_date,
      newCheckInDate: previous.check_in_date,
      newCheckOutDate: previous.check_out_date,
      previousTotal: Number(current.total_amount),
      nextTotal: Number(previous.total_amount),
    },
  });

  try {
    await sendReservationEmail(env, reservationId, "change_not_applied", {
      manageTokenFactory: () => createManageToken(env, reservationId),
    });
  } catch {
    // L'échec est déjà inscrit dans email_logs.
  }
  try {
    await syncReservationToGoogleCalendar(env, reservationId);
  } catch {
    // Agenda secondaire.
  }

  return true;
}

// Maintenance des holds de paiement en attente, exécutée avant chaque
// synchronisation Booking ICS (le cron toutes les 20 min) :
//   0. réconcilie les paiements SumUp restés « en attente » en base (webhook
//      perdu) — un client qui a payé ne doit jamais être expiré ;
//   1. envoie un rappel aux clients dont le hold expire bientôt ;
//   2. libère les holds expirés (réservations -> payment_expired, ou
//      retour au séjour d'origine si un complément n'est pas payé) ;
//   3. notifie les clients dont le hold vient d'expirer.
// Les échecs d'e-mail ne bloquent jamais la libération ni la synchronisation.
export async function runPendingPaymentHoldMaintenance(env) {
  const config = getConfig(env);
  const reminderWindow = config.pendingPaymentReminderWindowMinutes;
  const results = {
    reminders: [],
    expired: [],
    reverted: [],
    reconciliation: null,
    webhookDelivery: null,
  };

  // Étape 0 (avant tout le reste) : si le webhook SumUp n'a jamais été
  // délivré, le statut du checkout est relu chez SumUp. Une réservation payée
  // est confirmée ici AVANT que la libération des holds ne la déclare expirée
  // (incident 24.11.2026).
  try {
    results.reconciliation = await reconcileSumupPayments(env);
  } catch (error) {
    results.reconciliation = { error: error.message };
    await insertSyncLog(env, {
      unitId: null,
      syncType: "pending_payment_hold_maintenance",
      status: "failed",
      message: `Reconciliation step failed: ${error.message}`,
    });
  }

  // Un paiement confirmé sans aucun webhook reçu = webhook cassé : alerte
  // l'hôte (la réconciliation, elle, masque la panne côté client).
  try {
    results.webhookDelivery = await checkSumupWebhookDelivery(env);
  } catch (error) {
    results.webhookDelivery = { error: error.message };
  }

  try {
    const expiring = await getExpiringPendingPaymentReservations(env, reminderWindow);

    for (const reservation of expiring) {
      try {
        await sendPaymentReminderEmail(env, reservation.id);
        results.reminders.push({ reservationId: reservation.id, status: "sent" });
      } catch (error) {
        results.reminders.push({ reservationId: reservation.id, status: "failed", error: error.message });
      }
    }
  } catch (error) {
    await insertSyncLog(env, {
      unitId: null,
      syncType: "pending_payment_hold_maintenance",
      status: "failed",
      message: `Reminder step failed: ${error.message}`,
    });
  }

  let releaseResult;
  try {
    releaseResult = await releaseExpiredPendingPayments(env, {
      // Hold dont le statut SumUp n'a pas pu être vérifié : on repousse la
      // libération d'un cycle plutôt que de risquer de libérer des dates
      // peut-être déjà payées.
      skipReservationIds: results.reconciliation?.deferredReservationIds || [],
    });
  } catch (error) {
    await insertSyncLog(env, {
      unitId: null,
      syncType: "pending_payment_hold_maintenance",
      status: "failed",
      message: `Release step failed: ${error.message}`,
    });
    return { ok: false, results };
  }

  for (const reservationId of releaseResult.expiredInitial) {
    results.expired.push({ reservationId });
    try {
      await sendPaymentExpiredEmail(env, reservationId);
      results.expired[results.expired.length - 1].email = "sent";
    } catch (error) {
      results.expired[results.expired.length - 1].email = "failed";
      results.expired[results.expired.length - 1].error = error.message;
    }
  }

  for (const reservationId of releaseResult.unpaidAdjustments) {
    try {
      if (await dropUnpaidChange(env, reservationId, "supplement not paid in time")) {
        results.reverted.push({ reservationId });
      }
    } catch (error) {
      results.reverted.push({ reservationId, error: error.message });
    }
  }

  if (
    releaseResult.expiredInitial.length > 0 ||
    results.reverted.length > 0
  ) {
    await insertSyncLog(env, {
      unitId: null,
      syncType: "pending_payment_hold_maintenance",
      status: "success",
      message: `Released ${releaseResult.expiredInitial.length} expired hold(s), reverted ${results.reverted.length} unpaid adjustment(s)`,
      payloadSummary: results,
    });
  }

  return { ok: true, results };
}
