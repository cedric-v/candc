import { enumerateNights } from "./date.js";
import { getConfig, requireDb } from "./env.js";
import { generateOpaqueToken, sha256Hex } from "./security.js";

function redactSecret(value, visibleChars = 6) {
  if (!value || typeof value !== "string") {
    return null;
  }

  if (value.length <= visibleChars) {
    return "***";
  }

  return `***${value.slice(-visibleChars)}`;
}

export async function getUnitByCode(env, unitCode) {
  const db = requireDb(env);
  const code = unitCode || getConfig(env).defaultUnitCode;
  const unit = await db
    .prepare(
      `
        SELECT
          id,
          code,
          unit_type,
          public_reference_prefix,
          display_name,
          currency,
          default_base_rate,
          google_calendar_id,
          check_in_start_time,
          check_in_end_time,
          check_out_time,
          max_concurrent_reservations,
          features_json,
          settings_json,
          is_active
        FROM rentable_units
        WHERE code = ?
          AND is_active = 1
        LIMIT 1
      `,
    )
    .bind(code)
    .first();

  if (unit) {
    return normalizeUnitRecord(unit, env);
  }

  return null;
}

export async function getUnitByFeedToken(env, feedToken) {
  const db = requireDb(env);
  const record = await db
    .prepare(
      `
        SELECT
          rentable_units.id,
          rentable_units.code,
          rentable_units.unit_type,
          rentable_units.public_reference_prefix,
          rentable_units.display_name,
          rentable_units.currency,
          rentable_units.default_base_rate,
          rentable_units.google_calendar_id,
          rentable_units.check_in_start_time,
          rentable_units.check_in_end_time,
          rentable_units.check_out_time,
          rentable_units.max_concurrent_reservations,
          rentable_units.features_json,
          rentable_units.settings_json,
          rentable_units.is_active
        FROM rentable_units
        INNER JOIN external_calendar_sources
          ON external_calendar_sources.unit_id = rentable_units.id
        WHERE external_calendar_sources.export_feed_token = ?
          AND external_calendar_sources.is_active = 1
          AND rentable_units.is_active = 1
        LIMIT 1
      `,
    )
    .bind(feedToken)
    .first();

  return record ? normalizeUnitRecord(record, env) : null;
}

// Sources ICS actives à importer. `sourceCode = null` couvre TOUTES les OTA
// (booking, airbnb, vrbo, ...) : ajouter une source ne doit jamais imposer de
// modifier les appelants (sync, validation, contrôle live).
export async function getImportCalendarSources(env, sourceCode = null, unitCode = null) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          external_calendar_sources.id,
          external_calendar_sources.unit_id,
          external_calendar_sources.source_code,
          external_calendar_sources.source_kind,
          external_calendar_sources.import_url,
          external_calendar_sources.export_feed_token,
          external_calendar_sources.is_reference,
          rentable_units.code AS unit_code,
          rentable_units.display_name,
          rentable_units.unit_type
        FROM external_calendar_sources
        INNER JOIN rentable_units ON rentable_units.id = external_calendar_sources.unit_id
        WHERE external_calendar_sources.source_kind = 'ics'
          AND external_calendar_sources.is_active = 1
          AND rentable_units.is_active = 1
          AND (? IS NULL OR external_calendar_sources.source_code = ?)
          AND (? IS NULL OR rentable_units.code = ?)
        ORDER BY external_calendar_sources.is_reference DESC, rentable_units.code ASC
      `,
    )
    .bind(sourceCode, sourceCode, unitCode, unitCode)
    .all();

  return results || [];
}

export async function getLatestCalendarSyncForUnit(env, unitId, sourceCode = "booking") {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT last_synced_at
        FROM external_calendar_sources
        WHERE unit_id = ?
          AND source_code = ?
          AND is_active = 1
          AND is_reference = 1
        ORDER BY updated_at DESC
        LIMIT 1
      `,
    )
    .bind(unitId, sourceCode)
    .first();
}

function applyUnitEnvironmentOverrides(unitRecord, env) {
  if (!env || !unitRecord?.code) {
    return unitRecord;
  }

  const envKey = `MIN_STAY_NIGHTS_${unitRecord.code.toUpperCase().replaceAll("-", "_")}`;
  const rawValue = env[envKey];

  if (rawValue !== undefined && rawValue !== null && rawValue !== "") {
    const value = Number(rawValue);
    if (!Number.isNaN(value)) {
      unitRecord.settings = {
        ...unitRecord.settings,
        minStayNights: value,
      };
    }
  }

  return unitRecord;
}

function normalizeUnitRecord(unit, env) {
  const normalized = {
    id: unit.id,
    code: unit.code,
    unitType: unit.unit_type,
    publicReferencePrefix: unit.public_reference_prefix,
    displayName: unit.display_name,
    currency: unit.currency,
    defaultBaseRateChf:
      unit.default_base_rate === null || unit.default_base_rate === undefined
        ? null
        : Number(unit.default_base_rate),
    googleCalendarId: unit.google_calendar_id || null,
    checkInStartTime: unit.check_in_start_time,
    checkInEndTime: unit.check_in_end_time,
    checkOutTime: unit.check_out_time,
    maxConcurrentReservations: Number(unit.max_concurrent_reservations || 1),
    includedBaseFeatures: unit.features_json ? JSON.parse(unit.features_json) : [],
    settings: unit.settings_json ? JSON.parse(unit.settings_json) : {},
  };

  return applyUnitEnvironmentOverrides(normalized, env);
}

export async function getRatePeriodsForRange(env, unitId, startDate, endDate) {
  const db = requireDb(env);

  const { results } = await db
    .prepare(
      `
        SELECT id, unit_id, start_date, end_date, nightly_base_rate, label, priority
        FROM rate_periods
        WHERE unit_id IS ?
          AND is_active = 1
          AND start_date < ?
          AND end_date > ?
        ORDER BY priority DESC, start_date ASC
      `,
    )
    .bind(unitId, endDate, startDate)
    .all();

  return results || [];
}

export async function getNightlyRates(env, unit, startDate, endDate) {
  const nights = enumerateNights(startDate, endDate);
  const periods = await getRatePeriodsForRange(env, unit.id, startDate, endDate);
  const fallbackRate = unit.defaultBaseRateChf;

  const nightlyRates = nights.map((nightDate) => {
    const matchedPeriod = periods.find(
      (period) => period.start_date <= nightDate && period.end_date > nightDate,
    );

    return {
      date: nightDate,
      rate: matchedPeriod ? Number(matchedPeriod.nightly_base_rate) : fallbackRate,
      ratePeriodId: matchedPeriod?.id || null,
      label: matchedPeriod?.label || "default",
    };
  });

  if (nightlyRates.some((night) => night.rate === null || night.rate === undefined)) {
    throw new Error("unit_base_rate_not_configured");
  }

  return nightlyRates;
}

function pendingHoldMinutes(env) {
  return Math.max(1, Math.round(Number(getConfig(env).pendingPaymentHoldMinutes || 30)));
}

function pendingHoldCutoffModifier(env) {
  return `-${pendingHoldMinutes(env)} minutes`;
}

export async function getAvailabilityConflicts(env, unitId, startDate, endDate) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT id, unit_id, source, external_uid, reservation_id, start_date, end_date, status
        FROM calendar_blocks
        WHERE unit_id IS ?
          AND (status IN ('active', 'confirmed') OR (status = 'pending_payment' AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)))
          AND start_date < ?
          AND end_date > ?
        ORDER BY start_date ASC
      `,
    )
    .bind(unitId, pendingHoldCutoffModifier(env), endDate, startDate)
    .all();

  return results || [];
}

export async function getAvailabilityConflictsExcludingReservation(
  env,
  unitId,
  startDate,
  endDate,
  reservationId,
) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT id, unit_id, source, external_uid, reservation_id, start_date, end_date, status
        FROM calendar_blocks
        WHERE unit_id IS ?
          AND (status IN ('active', 'confirmed') OR (status = 'pending_payment' AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)))
          AND start_date < ?
          AND end_date > ?
          AND (reservation_id IS NULL OR reservation_id != ?)
        ORDER BY start_date ASC
      `,
    )
    .bind(unitId, pendingHoldCutoffModifier(env), endDate, startDate, reservationId)
    .all();

  return results || [];
}

export async function insertPendingReservation(env, unit, reservation, pricing, manageTokenHash) {
  const db = requireDb(env);
  const reservationId = crypto.randomUUID();
  const prefix = unit.publicReferencePrefix || "BOOK";
  const publicReference = `${prefix}-${reservation.checkInDate.replaceAll("-", "")}-${reservationId.slice(0, 8).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const calendarBlockId = crypto.randomUUID();
  const tokenId = crypto.randomUUID();

  await db.batch([
    db
      .prepare(
        `
          INSERT INTO reservations (
            id, unit_id, unit_code, public_reference, locale, source, status,
            guest_first_name, guest_last_name, guest_email, guest_phone,
            guest_mobile_phone, guest_address_street, guest_address_zip, guest_address_city, guest_address_country,
            guest_date_of_birth, guest_nationality, guest_id_document_number,
            additional_guests_json,
            vehicle_type, vehicle_length_m, adults, children, infants, remarks, guest_details_json,
            check_in_date, check_out_date, check_in_start_time, check_in_end_time, check_out_time,
            wc_shower_requested, wc_shower_confirmed, refundable_policy_type,
            booked_at, arrival_less_than_24h, base_rate_snapshot,
            base_amount, tourist_tax_amount, options_amount, guest_surcharge_amount,
            long_stay_discount_amount, non_refundable_discount_amount, weekly_stay_discount_amount,
            payment_fee_amount, total_amount, currency,
            created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?
          )
        `,
      )
      .bind(
        reservationId,
        unit.id,
        unit.code,
        publicReference,
        reservation.locale || "fr",
        "direct",
        "pending_payment",
        reservation.guestFirstName,
        reservation.guestLastName,
        reservation.guestEmail,
        reservation.guestPhone || null,
        reservation.guestMobilePhone || null,
        reservation.guestAddressStreet || null,
        reservation.guestAddressZip || null,
        reservation.guestAddressCity || null,
        reservation.guestAddressCountry || null,
        reservation.guestDateOfBirth || null,
        reservation.guestNationality || null,
        reservation.guestIdDocumentNumber || null,
        JSON.stringify(reservation.additionalGuests || []),
        reservation.vehicleType || null,
        reservation.vehicleLengthM || null,
        reservation.adults,
        reservation.children,
        reservation.infants || 0,
        reservation.remarks || null,
        JSON.stringify({
          vehicleType: reservation.vehicleType || null,
          vehicleLengthM: reservation.vehicleLengthM || null,
          infants: reservation.infants || 0,
          wcShowerRequested: Boolean(reservation.wcShowerRequested),
        }),
        reservation.checkInDate,
        reservation.checkOutDate,
        reservation.checkInStartTime,
        reservation.checkInEndTime,
        reservation.checkOutTime,
        reservation.wcShowerRequested ? 1 : 0,
        0,
        pricing.refundablePolicyType,
        nowIso,
        pricing.arrivalLessThan24h ? 1 : 0,
        JSON.stringify(pricing.nightlyRates),
        pricing.baseAmount,
        pricing.touristTaxAmount,
        pricing.optionsAmount,
        pricing.guestSurchargeAmount || 0,
        pricing.longStayDiscountAmount,
        pricing.nonRefundableDiscountAmount,
        pricing.weeklyStayDiscountAmount || 0,
        pricing.paymentFeeAmount,
        pricing.totalAmount,
        pricing.currency,
        nowIso,
        nowIso,
      ),
    db
      .prepare(
        `
          INSERT INTO calendar_blocks (
            id, unit_id, source, external_uid, reservation_id, start_date, end_date, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .bind(
        calendarBlockId,
        unit.id,
        "direct",
        null,
        reservationId,
        reservation.checkInDate,
        reservation.checkOutDate,
        "pending_payment",
        nowIso,
        nowIso,
      ),
    db
      .prepare(
        `
          INSERT INTO booking_tokens (
            id, reservation_id, token_hash, purpose, expires_at, revoked_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .bind(
        tokenId,
        reservationId,
        manageTokenHash,
        "manage_booking",
        manageTokenExpiresAtIso(env),
        null,
        nowIso,
      ),
  ]);

  return {
    reservationId,
    publicReference,
  };
}

function manageTokenExpiresAtIso(env) {
  const days = Math.max(1, Math.round(Number(getConfig(env).manageTokenTtlDays || 365)));
  return new Date(Date.now() + days * 86400000).toISOString();
}

export async function revokeReservationManageTokens(env, reservationId) {
  const db = requireDb(env);
  await db
    .prepare(
      `
        UPDATE booking_tokens
        SET revoked_at = ?
        WHERE reservation_id = ?
          AND purpose = 'manage_booking'
          AND revoked_at IS NULL
      `,
    )
    .bind(new Date().toISOString(), reservationId)
    .run();
}

export async function createManageToken(env, reservationId, { rotate = false } = {}) {
  const db = requireDb(env);

  if (rotate) {
    // Renouvellement : un seul lien de gestion actif à la fois pour une
    // réservation. Les anciens liens cessent de fonctionner immédiatement
    // (getReservationForManageToken filtre revoked_at IS NULL).
    await revokeReservationManageTokens(env, reservationId);
  }

  const manageToken = generateOpaqueToken();
  const manageTokenHash = await sha256Hex(manageToken);
  const nowIso = new Date().toISOString();
  const expiresAt = manageTokenExpiresAtIso(env);

  await db
    .prepare(
      `
        INSERT INTO booking_tokens (
          id, reservation_id, token_hash, purpose, expires_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
    )
    .bind(crypto.randomUUID(), reservationId, manageTokenHash, "manage_booking", expiresAt, null, nowIso)
    .run();

  return manageToken;
}

// Réservations à publier dans le flux ICS sortant : séjours confirmés, y
// compris les ajustements de dates en attente de paiement (`
// pending_adjustment_payment`). Pour ces derniers, on publie la période du bloc :
// elle couvre l'ancien ET le nouveau séjour, car l'ancien est rétabli si le
// complément n'est pas payé (`restorePreviousStay`).
// En revanche les holds de paiement INITIAL (`pending_payment`) en sont
// volontairement exclus : un client n'ayant pas encore payé ne bloque pas les
// OTA.
export async function getReservationsForIcsFeed(env, unitId) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          id,
          unit_code,
          public_reference,
          guest_first_name,
          guest_last_name,
          COALESCE(
            (SELECT MIN(start_date) FROM calendar_blocks
             WHERE reservation_id = reservations.id AND status = 'pending_payment'),
            check_in_date
          ) AS check_in_date,
          COALESCE(
            (SELECT MAX(end_date) FROM calendar_blocks
             WHERE reservation_id = reservations.id AND status = 'pending_payment'),
            check_out_date
          ) AS check_out_date,
          status
        FROM reservations
        WHERE unit_id IS ?
          AND status IN (
            'confirmed', 'modified', 'refund_due', 'pending_refund',
            'pending_adjustment_payment'
          )
        ORDER BY check_in_date ASC
      `,
    )
    .bind(unitId)
    .all();

  return results || [];
}

// Blocages manuels actifs pour une unité, utilisés par le flux iCal d'export
// afin qu'ils soient aussi répercutés sur Booking.com / Airbnb.
export async function getManualCalendarBlocksForUnit(env, unitId) {
  const blocks = await listManualCalendarBlocks(env);
  return blocks.filter(
    (block) => block.unit_id === unitId && block.status === "active",
  );
}

// Étiquette `calendar_blocks.source` d'un bloc importé depuis une OTA.
// Convention unique (utilisée à l'import comme au rapprochement) : ne pas la
// reconstruire "à la main" ailleurs.
export function externalBlockSourceTag(sourceRecord) {
  return `${sourceRecord.source_code}_${sourceRecord.source_kind}`;
}

export async function replaceExternalCalendarBlocks(env, sourceRecord, events) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();
  const sourceTag = externalBlockSourceTag(sourceRecord);
  const statements = [
    db
      .prepare(
        `
          DELETE FROM calendar_blocks
          WHERE unit_id = ?
            AND reservation_id IS NULL
            AND source = ?
        `,
      )
      .bind(sourceRecord.unit_id, sourceTag),
  ];

  for (const event of events) {
    statements.push(
      db
        .prepare(
          `
            INSERT INTO calendar_blocks (
              id, unit_id, source, external_uid, reservation_id, start_date, end_date, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .bind(
          crypto.randomUUID(),
          sourceRecord.unit_id,
          sourceTag,
          event.uid,
          null,
          event.startDate,
          event.endDate,
          "active",
          nowIso,
          nowIso,
        ),
    );
  }

  await db.batch(statements);
}

// Détecte les surbookings entre un bloc OTA importé (Booking / Airbnb) et une
// réservation directe confirmée sur la même unité. Appelé après chaque import
// ICS : l'OTA a pu vendre des dates que nous avions déjà confirmées en direct
// (notre flux d'export n'a pas encore été repris par l'OTA, ou l'inverse).
// On ne peut pas empêcher le chevauchement a posteriori, mais l'hôte doit être
// alerté immédiatement pour arbitrer.
export async function findExternalDirectOverlapsForUnit(env, unitId) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          calendar_blocks.source AS external_source,
          calendar_blocks.start_date AS external_start_date,
          calendar_blocks.end_date AS external_end_date,
          reservations.id AS reservation_id,
          reservations.public_reference,
          reservations.unit_code,
          reservations.check_in_date,
          reservations.check_out_date,
          reservations.guest_first_name,
          reservations.guest_last_name,
          reservations.status AS reservation_status
        FROM calendar_blocks
        INNER JOIN reservations ON reservations.unit_id = calendar_blocks.unit_id
        WHERE calendar_blocks.unit_id IS ?
          AND calendar_blocks.reservation_id IS NULL
          AND calendar_blocks.external_uid IS NOT NULL
          AND calendar_blocks.status IN ('active', 'confirmed')
          AND reservations.status IN ('confirmed', 'modified', 'refund_due', 'pending_refund')
          AND reservations.check_in_date < calendar_blocks.end_date
          AND reservations.check_out_date > calendar_blocks.start_date
        ORDER BY calendar_blocks.start_date ASC
      `,
    )
    .bind(unitId)
    .all();

  return results || [];
}

// Nombre de blocages OTA importés à venir pour une source donnée. Sert à
// détecter un flux qui devient subitement vide alors qu'il bloquait des nuits
// (feed tronqué ou réinitialisé côté OTA) : les dates ne doivent pas être
// ré-ouvertes en silence.
export async function countFutureExternalBlocks(env, unitId, sourceTag, todayIso) {
  const db = requireDb(env);
  const row = await db
    .prepare(
      `
        SELECT COUNT(*) AS block_count
        FROM calendar_blocks
        WHERE unit_id IS ?
          AND reservation_id IS NULL
          AND source = ?
          AND end_date > ?
      `,
    )
    .bind(unitId, sourceTag, todayIso)
    .first();

  return Number(row?.block_count || 0);
}

// Blocs OTA à venir (réservations importées depuis Booking.com, Airbnb,
// Nomady, Vrbo…). Sert au tableau de bord admin : voir d'un coup d'œil quelles
// réservations à venir viennent d'une OTA et ouvrir l'extranet correspondant
// pour consulter les détails/voyageur. On ne renvoie que les blocs externes
// (external_uid non nul, sans réservation directe liée).
export async function listUpcomingExternalCalendarBlocks(env, todayIso, limit = 200) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          calendar_blocks.id,
          calendar_blocks.unit_id,
          calendar_blocks.source,
          calendar_blocks.external_uid,
          calendar_blocks.start_date,
          calendar_blocks.end_date,
          rentable_units.code AS unit_code,
          rentable_units.display_name AS unit_display_name
        FROM calendar_blocks
        LEFT JOIN rentable_units ON rentable_units.id = calendar_blocks.unit_id
        WHERE calendar_blocks.reservation_id IS NULL
          AND calendar_blocks.external_uid IS NOT NULL
          AND calendar_blocks.status IN ('active', 'confirmed')
          AND calendar_blocks.end_date > ?
        ORDER BY calendar_blocks.start_date ASC
        LIMIT ?
      `,
    )
    .bind(todayIso, limit)
    .all();

  return results || [];
}

export async function updateCalendarSourceSync(env, sourceId, syncStatus) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `
        UPDATE external_calendar_sources
        SET last_synced_at = ?, updated_at = ?
        WHERE id = ?
      `,
    )
    .bind(nowIso, nowIso, sourceId)
    .run();

  if (syncStatus) {
    await insertSyncLog(env, {
      unitId: syncStatus.unitId || null,
      syncType: syncStatus.syncType,
      status: syncStatus.status,
      message: syncStatus.message || null,
      payloadSummary: syncStatus.payloadSummary || null,
    });
  }
}

// Blocages manuels créés depuis l'admin : source = 'manual', sans
// réservation associée. Ils bloquent la disponibilité directe (voir
// getAvailabilityConflicts) mais ne sont jamais touchés par l'import ICS,
// qui ne supprime que les blocs de sa propre source (`booking_ics`, etc.).
// La colonne `note` vient de la migration 0015 ; les helpers retombent sur
// une requête sans note si elle n'est pas encore appliquée.
export const MANUAL_CALENDAR_BLOCK_SOURCE = "manual";

export async function listManualCalendarBlocks(env) {
  const db = requireDb(env);
  const runQuery = (withNote) =>
    db
      .prepare(
        `
          SELECT
            calendar_blocks.id,
            calendar_blocks.unit_id,
            calendar_blocks.source,
            calendar_blocks.start_date,
            calendar_blocks.end_date,
            calendar_blocks.status,
            ${withNote ? "calendar_blocks.note," : ""}
            calendar_blocks.created_at,
            calendar_blocks.updated_at,
            rentable_units.code AS unit_code,
            rentable_units.display_name AS unit_display_name
          FROM calendar_blocks
          LEFT JOIN rentable_units ON rentable_units.id = calendar_blocks.unit_id
          WHERE calendar_blocks.source = ?
            AND calendar_blocks.reservation_id IS NULL
          ORDER BY calendar_blocks.start_date ASC
        `,
      )
      .bind(MANUAL_CALENDAR_BLOCK_SOURCE)
      .all();

  try {
    const { results } = await runQuery(true);
    return results || [];
  } catch (error) {
    if (!/note/i.test(error?.message || "")) {
      throw error;
    }

    const { results } = await runQuery(false);
    return (results || []).map((row) => ({ ...row, note: null }));
  }
}

export async function createManualCalendarBlock(env, block) {
  const db = requireDb(env);
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const insert = (withNote) =>
    db
      .prepare(
        `
          INSERT INTO calendar_blocks (
            id, unit_id, source, external_uid, reservation_id, start_date, end_date, status${withNote ? ", note" : ""}, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 'active'${withNote ? ", ?" : ""}, ?, ?)
        `,
      )
      .bind(
        id,
        block.unitId,
        MANUAL_CALENDAR_BLOCK_SOURCE,
        block.startDate,
        block.endDate,
        ...(withNote ? [block.note || null] : []),
        nowIso,
        nowIso,
      )
      .run();

  try {
    await insert(true);
  } catch (error) {
    if (!/note/i.test(error?.message || "")) {
      throw error;
    }

    await insert(false);
  }

  return id;
}

export async function deleteManualCalendarBlock(env, blockId) {
  const db = requireDb(env);
  const result = await db
    .prepare(
      `
        DELETE FROM calendar_blocks
        WHERE id = ?
          AND source = ?
          AND reservation_id IS NULL
      `,
    )
    .bind(blockId, MANUAL_CALENDAR_BLOCK_SOURCE)
    .run();

  return result?.meta?.changes ?? 0;
}

// La colonne `reservation_id` vient de la migration 0019 : sans elle, le lien
// vers la réservation n'existait que dans `payload_summary` JSON (ni indexable
// ni joignable). Comme `createManualCalendarBlock` avec `note`, les helpers
// retombent sur une requête sans la colonne tant que la migration n'est pas
// appliquée : un déploiement de code ne doit jamais casser le journal.
export async function insertSyncLog(env, log) {
  const db = requireDb(env);
  // La plupart des appelants passent déjà `reservationId` dans le payload ; on
  // l'en extrait pour que la colonne soit peuplée sans toucher 30 appels.
  const reservationId = log.reservationId || log.payloadSummary?.reservationId || null;

  const insert = (withReservationId) =>
    db
      .prepare(
        `
          INSERT INTO sync_logs (
            id, unit_id, sync_type, status, message, payload_summary${withReservationId ? ", reservation_id" : ""}, created_at
          ) VALUES (?, ?, ?, ?, ?, ?${withReservationId ? ", ?" : ""}, ?)
        `,
      )
      .bind(
        crypto.randomUUID(),
        log.unitId || null,
        log.syncType,
        log.status,
        log.message || null,
        log.payloadSummary ? JSON.stringify(log.payloadSummary) : null,
        ...(withReservationId ? [reservationId] : []),
        new Date().toISOString(),
      )
      .run();

  try {
    await insert(true);
  } catch (error) {
    if (!/reservation_id/i.test(error?.message || "")) {
      throw error;
    }

    await insert(false);
  }
}

export async function insertPaymentRecord(env, payment) {
  const db = requireDb(env);
  const paymentId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `
        INSERT INTO payments (
          id, reservation_id, provider, provider_checkout_id, provider_payment_reference,
          type, status, amount, currency, raw_payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    )
    .bind(
      paymentId,
      payment.reservationId,
      payment.provider,
      payment.providerCheckoutId || null,
      payment.providerPaymentReference || null,
      payment.type,
      payment.status,
      payment.amount,
      payment.currency,
      payment.rawPayload ? JSON.stringify(payment.rawPayload) : null,
      nowIso,
      nowIso,
    )
    .run();

  return paymentId;
}

export async function updatePaymentByCheckoutId(env, checkoutId, updates) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `
        UPDATE payments
        SET
          provider_payment_reference = COALESCE(?, provider_payment_reference),
          status = COALESCE(?, status),
          raw_payload = COALESCE(?, raw_payload),
          updated_at = ?
        WHERE provider_checkout_id = ?
      `,
    )
    .bind(
      updates.providerPaymentReference || null,
      updates.status || null,
      updates.rawPayload ? JSON.stringify(updates.rawPayload) : null,
      nowIso,
      checkoutId,
    )
    .run();
}

// Le bloc reprend les dates du séjour : pendant l'attente d'un complément, il
// couvrait aussi les anciennes dates.
export async function updateReservationAndCalendarStatus(env, reservationId, reservationStatus, calendarBlockStatus) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `
          UPDATE reservations
          SET status = ?, updated_at = ?
          WHERE id = ?
        `,
      )
      .bind(reservationStatus, nowIso, reservationId),
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET
            status = ?,
            start_date = (SELECT check_in_date FROM reservations WHERE id = calendar_blocks.reservation_id),
            end_date = (SELECT check_out_date FROM reservations WHERE id = calendar_blocks.reservation_id),
            updated_at = ?
          WHERE reservation_id = ?
        `,
      )
      .bind(calendarBlockStatus, nowIso, reservationId),
  ]);
}

// Passe le flag de confirmation WC-douche à 1 ou 0 pour une réservation qui
// a demandé l'option. La garde `wc_shower_requested = 1` empêche de confirmer
// une option qui n'a pas été demandée (ou a été retirée par le client).
export async function setReservationWcConfirmation(env, reservationId, confirmed) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  const result = await db
    .prepare(
      `
        UPDATE reservations
        SET wc_shower_confirmed = ?, updated_at = ?
        WHERE id = ? AND wc_shower_requested = 1
      `,
    )
    .bind(confirmed ? 1 : 0, nowIso, reservationId)
    .run();

  return Boolean(result?.meta?.changes > 0);
}

export async function markReservationPaymentSetupFailed(env, reservationId, reason) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `
          UPDATE reservations
          SET status = 'payment_setup_failed', updated_at = ?, remarks = TRIM(COALESCE(remarks, '') || ?)
          WHERE id = ?
        `,
      )
      .bind(nowIso, `\n[payment_setup_failed] ${reason}`, reservationId),
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET status = 'released', updated_at = ?
          WHERE reservation_id = ?
        `,
      )
      .bind(nowIso, reservationId),
  ]);
}

// Paiements SumUp encore « en attente » côté base alors que le client a pu
// payer : base de la réconciliation (`_lib/payment-reconciliation.js`).
//
// Le webhook est la voie nominale, mais il peut ne jamais arriver (incident
// 24.11.2026 : paiement encaissé à 18:08, hold expiré à 18:40, client et hôte
// notifiés à tort). On relit donc le statut réel chez SumUp pour :
//   - les holds encore actifs (`pending_payment`),
//   - les compléments de modification (`pending_adjustment_payment`),
//   - les réservations déjà libérées (`payment_expired`) qu'un paiement tardif
//     doit pouvoir ressusciter — toujours avec revérification des dates ;
//   - les checkouts abandonnés d'une réservation déjà confirmée ou annulée,
//     pour détecter un paiement inattendu (double paiement).
// `reservationId` cible une seule réservation (réparation manuelle en admin) et
// ignore alors la fenêtre de temps.
export async function listSumupPaymentsAwaitingConfirmation(env, options = {}) {
  const db = requireDb(env);
  const reservationId = options.reservationId || null;
  const windowHours = Math.max(1, Number(options.windowHours || 72));
  const limit = Math.min(200, Math.max(1, Number(options.limit || 50)));
  const conditions = [
    "payments.provider = 'sumup'",
    "payments.provider_checkout_id IS NOT NULL",
    // `failed` inclus : un checkout peut repasser en PAID si le client réessaie
    // avec une autre carte DANS LA MÊME session SumUp. Les statuts
    // `cancelled`/`expired`, eux, sont définitifs et ne sont plus relus.
    "payments.status IN ('pending', 'unknown', 'failed')",
    "payments.type IN ('initial', 'adjustment')",
    // Pas de filtre sur le statut de la réservation : un checkout resté
    // « en attente » sur une réservation déjà confirmée ou annulée peut lui
    // aussi avoir été payé (double paiement depuis un second onglet, paiement
    // après annulation). `applySumupCheckoutStatus` ne l'applique alors pas à
    // la réservation mais l'enregistre et alerte l'hôte.
  ];
  const binds = [];

  if (reservationId) {
    conditions.push("reservations.id = ?");
    binds.push(reservationId);
  } else {
    conditions.push("payments.created_at >= ?");
    binds.push(new Date(Date.now() - windowHours * 60 * 60 * 1000).toISOString());
  }

  const { results } = await db
    .prepare(
      `
        SELECT
          payments.id AS payment_id,
          payments.provider_checkout_id,
          payments.type AS payment_type,
          payments.status AS payment_status,
          payments.amount,
          payments.currency,
          payments.created_at AS payment_created_at,
          reservations.id AS reservation_id,
          reservations.public_reference,
          reservations.status AS reservation_status,
          reservations.unit_id,
          reservations.unit_code,
          reservations.guest_email
        FROM payments
        INNER JOIN reservations ON reservations.id = payments.reservation_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY payments.created_at DESC
        LIMIT ?
      `,
    )
    .bind(...binds, limit)
    .all();

  return results || [];
}

// Paiements SumUp passés `paid` sans qu'AUCUN webhook n'ait été reçu pour la
// réservation depuis la création du checkout : c'est le signal d'un webhook
// cassé (incident 26.10 → 24.11.2026, un mois sans aucune confirmation par
// webhook, sans la moindre alerte). La réconciliation masque la panne côté
// client (confirmation en ≤ 20 min, ou immédiate sur la page de
// confirmation) : sans cette détection, l'hôte ne le saurait jamais.
//
// `graceMinutes` laisse au webhook le temps d'arriver (il arrive normalement
// en quelques secondes) ; les paiements déjà signalés
// (`sumup_webhook_missing`) sont exclus pour n'alerter qu'une fois.
export async function listSumupPaymentsMissingWebhook(env, options = {}) {
  const db = requireDb(env);
  const graceMinutes = Math.max(1, Number(options.graceMinutes || 15));
  const windowHours = Math.max(1, Number(options.windowHours || 24));
  const now = Date.now();
  const since = new Date(now - windowHours * 60 * 60 * 1000).toISOString();
  const until = new Date(now - graceMinutes * 60 * 1000).toISOString();

  const { results } = await db
    .prepare(
      `
        SELECT
          payments.provider_checkout_id,
          payments.type AS payment_type,
          payments.created_at AS payment_created_at,
          payments.updated_at AS payment_updated_at,
          reservations.id AS reservation_id,
          reservations.public_reference
        FROM payments
        INNER JOIN reservations ON reservations.id = payments.reservation_id
        WHERE payments.provider = 'sumup'
          AND payments.provider_checkout_id IS NOT NULL
          AND payments.type IN ('initial', 'adjustment')
          AND payments.status = 'paid'
          AND payments.updated_at >= ?
          AND payments.updated_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM sync_logs
            WHERE sync_logs.reservation_id = payments.reservation_id
              AND sync_logs.sync_type IN ('sumup_webhook_received', 'sumup_webhook_missing')
              AND sync_logs.created_at >= payments.created_at
          )
        ORDER BY payments.updated_at DESC
        LIMIT 20
      `,
    )
    .bind(since, until)
    .all();

  return results || [];
}

export async function getReservationByCheckoutId(env, checkoutId) {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT
          reservations.id,
          reservations.unit_id,
          reservations.unit_code,
          reservations.public_reference,
          reservations.status,
          reservations.guest_email,
          payments.provider_checkout_id,
          payments.type AS payment_type
        FROM reservations
        INNER JOIN payments ON payments.reservation_id = reservations.id
        WHERE payments.provider_checkout_id = ?
        LIMIT 1
      `,
    )
    .bind(checkoutId)
    .first();
}

export async function getReservationForCalendarSync(env, reservationId) {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT
          reservations.id,
          reservations.unit_id,
          reservations.unit_code,
          reservations.public_reference,
          reservations.locale,
          reservations.status,
          reservations.guest_first_name,
          reservations.guest_last_name,
          reservations.guest_email,
          reservations.guest_phone,
          reservations.vehicle_type,
          reservations.vehicle_length_m,
          reservations.adults,
          reservations.children,
          reservations.infants,
          reservations.remarks,
          reservations.check_in_date,
          reservations.check_out_date,
          reservations.check_in_start_time,
          reservations.check_in_end_time,
          reservations.check_out_time,
          reservations.wc_shower_requested,
          reservations.wc_shower_confirmed,
          reservations.total_amount,
          reservations.currency,
          reservations.google_calendar_event_id,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name,
          rentable_units.google_calendar_id,
          (
            SELECT payments.status
            FROM payments
            WHERE payments.reservation_id = reservations.id
            ORDER BY payments.created_at DESC
            LIMIT 1
          ) AS payment_status
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.id = ?
        LIMIT 1
      `,
    )
    .bind(reservationId)
    .first();
}

export async function updateReservationGoogleCalendarEventId(env, reservationId, eventId) {
  const db = requireDb(env);
  await db
    .prepare(
      `
        UPDATE reservations
        SET google_calendar_event_id = ?, updated_at = ?
        WHERE id = ?
      `,
    )
    .bind(eventId, new Date().toISOString(), reservationId)
    .run();
}

export async function getReservationForManageToken(env, tokenHash) {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT
          reservations.id,
          reservations.unit_id,
          reservations.unit_code,
          reservations.public_reference,
          reservations.locale,
          reservations.status,
          reservations.guest_first_name,
          reservations.guest_last_name,
          reservations.guest_email,
          reservations.guest_phone,
          reservations.vehicle_type,
          reservations.vehicle_length_m,
          reservations.adults,
          reservations.children,
          reservations.infants,
          reservations.remarks,
          reservations.check_in_date,
          reservations.check_out_date,
          reservations.check_in_start_time,
          reservations.check_in_end_time,
          reservations.check_out_time,
          reservations.wc_shower_requested,
          reservations.wc_shower_confirmed,
          reservations.refundable_policy_type,
          reservations.booked_at,
          reservations.arrival_less_than_24h,
          reservations.base_rate_snapshot,
          reservations.base_amount,
          reservations.tourist_tax_amount,
          reservations.options_amount,
          reservations.long_stay_discount_amount,
          reservations.non_refundable_discount_amount,
          reservations.payment_fee_amount,
          reservations.total_amount,
          reservations.currency,
          reservations.google_calendar_event_id,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name,
          rentable_units.google_calendar_id,
          (
            SELECT payments.status
            FROM payments
            WHERE payments.reservation_id = reservations.id
            ORDER BY payments.created_at DESC
            LIMIT 1
          ) AS payment_status
        FROM booking_tokens
        INNER JOIN reservations ON reservations.id = booking_tokens.reservation_id
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE booking_tokens.token_hash = ?
          AND booking_tokens.purpose = 'manage_booking'
          AND booking_tokens.revoked_at IS NULL
          AND (booking_tokens.expires_at IS NULL OR booking_tokens.expires_at > ?)
        LIMIT 1
      `,
    )
    .bind(tokenHash, new Date().toISOString())
    .first();
}

export async function getReservationForEmail(env, reservationId) {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT
          reservations.*,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name,
          rentable_units.google_calendar_id,
          (
            SELECT payments.status
            FROM payments
            WHERE payments.reservation_id = reservations.id
            ORDER BY payments.created_at DESC
            LIMIT 1
          ) AS payment_status
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.id = ?
        LIMIT 1
      `,
    )
    .bind(reservationId)
    .first();
}

export async function getPaymentsForReservation(env, reservationId) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          id,
          provider,
          provider_checkout_id,
          provider_payment_reference,
          type,
          status,
          amount,
          currency,
          raw_payload,
          created_at,
          updated_at
        FROM payments
        WHERE reservation_id = ?
        ORDER BY created_at DESC
      `,
    )
    .bind(reservationId)
    .all();

  return results || [];
}

export async function getReservationByPublicReference(env, publicReference) {
  const db = requireDb(env);
  return db
    .prepare(
      `
        SELECT
          reservations.id,
          reservations.unit_id,
          reservations.unit_code,
          reservations.public_reference,
          reservations.locale,
          reservations.status,
          reservations.guest_first_name,
          reservations.guest_last_name,
          reservations.guest_email,
          reservations.check_in_date,
          reservations.check_out_date,
          reservations.total_amount,
          reservations.currency,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name,
          (
            SELECT payments.status
            FROM payments
            WHERE payments.reservation_id = reservations.id
            ORDER BY payments.created_at DESC
            LIMIT 1
          ) AS payment_status
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.public_reference = ?
        LIMIT 1
      `,
    )
    .bind(publicReference)
    .first();
}

// Colonnes qu'une modification de séjour change, et qu'un complément impayé
// doit rétablir.
const STAY_COLUMNS = [
  "check_in_date",
  "check_out_date",
  "check_in_start_time",
  "check_in_end_time",
  "check_out_time",
  "adults",
  "children",
  "infants",
  "vehicle_type",
  "vehicle_length_m",
  "remarks",
  "wc_shower_requested",
  "wc_shower_confirmed",
  "refundable_policy_type",
  "arrival_less_than_24h",
  "base_rate_snapshot",
  "base_amount",
  "tourist_tax_amount",
  "options_amount",
  "guest_surcharge_amount",
  "long_stay_discount_amount",
  "non_refundable_discount_amount",
  "weekly_stay_discount_amount",
  "payment_fee_amount",
  "total_amount",
  "status",
];

function heldPeriod(updates, previousStay) {
  const starts = [updates.checkInDate, previousStay?.check_in_date].filter(Boolean).sort();
  const ends = [updates.checkOutDate, previousStay?.check_out_date].filter(Boolean).sort();
  return [starts[0], ends.at(-1)];
}

// Annule une modification dont le complément n'a pas été payé : rétablit le
// séjour d'origine (dates, options, montants, statut). Ne fait rien si le
// paiement est arrivé entre-temps. Renvoie l'avant/après pour le journal.
export async function restorePreviousStay(env, reservationId) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();
  const current = await db
    .prepare(
      `
        SELECT unit_id, public_reference, check_in_date, check_out_date, total_amount, guest_details_json
        FROM reservations
        WHERE id = ? AND status = 'pending_adjustment_payment'
      `,
    )
    .bind(reservationId)
    .first();
  const previous = JSON.parse(current?.guest_details_json || "{}").previousStay;

  if (!previous) {
    return null;
  }

  await db.batch([
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET start_date = ?, end_date = ?, status = 'confirmed', updated_at = ?
          WHERE reservation_id = ?
            AND EXISTS (
              SELECT 1 FROM reservations
              WHERE id = calendar_blocks.reservation_id AND status = 'pending_adjustment_payment'
            )
        `,
      )
      .bind(previous.check_in_date, previous.check_out_date, nowIso, reservationId),
    db
      .prepare(
        `
          UPDATE reservations
          SET ${STAY_COLUMNS.map((column) => `${column} = ?`).join(", ")}, updated_at = ?
          WHERE id = ? AND status = 'pending_adjustment_payment'
        `,
      )
      .bind(...STAY_COLUMNS.map((column) => previous[column]), nowIso, reservationId),
  ]);

  return { current, previous };
}

// Modifie le séjour (dates, voyageurs, montants). L'identité du voyageur n'est
// volontairement pas touchée : aucun appelant ne la modifie, et l'écrire ici
// avec des champs absents faisait échouer toute modification côté client.
//
// Complément à payer (`pending_adjustment_payment`) : la modification n'est
// acquise qu'une fois payée (CGV §5). Le séjour d'origine est donc gardé dans
// `guest_details_json.previousStay` et le bloc tient les deux périodes.
export async function updateReservationBookingDetails(env, reservationId, updates) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();
  const awaitsPayment = updates.status === "pending_adjustment_payment";
  const previousStay = awaitsPayment
    ? await db
        .prepare(`SELECT ${STAY_COLUMNS.join(", ")} FROM reservations WHERE id = ?`)
        .bind(reservationId)
        .first()
    : null;
  const [blockStart, blockEnd] = heldPeriod(updates, previousStay);

  await db.batch([
    db
      .prepare(
        `
          UPDATE reservations
          SET
            check_in_date = ?,
            check_out_date = ?,
            check_in_start_time = ?,
            check_in_end_time = ?,
            check_out_time = ?,
            adults = ?,
            children = ?,
            infants = ?,
            vehicle_type = ?,
            vehicle_length_m = ?,
            remarks = ?,
            guest_details_json = ?,
            wc_shower_requested = ?,
            refundable_policy_type = ?,
            arrival_less_than_24h = ?,
            base_rate_snapshot = ?,
            base_amount = ?,
            tourist_tax_amount = ?,
            options_amount = ?,
            guest_surcharge_amount = ?,
            long_stay_discount_amount = ?,
            non_refundable_discount_amount = ?,
            weekly_stay_discount_amount = ?,
            payment_fee_amount = ?,
            total_amount = ?,
            status = ?,
            updated_at = ?
          WHERE id = ?
        `,
      )
      .bind(
        updates.checkInDate,
        updates.checkOutDate,
        updates.checkInStartTime,
        updates.checkInEndTime,
        updates.checkOutTime,
        updates.adults,
        updates.children,
        updates.infants || 0,
        updates.vehicleType || null,
        updates.vehicleLengthM ?? null,
        updates.remarks || null,
        JSON.stringify({
          vehicleType: updates.vehicleType || null,
          vehicleLengthM: updates.vehicleLengthM ?? null,
          infants: updates.infants || 0,
          wcShowerRequested: Boolean(updates.wcShowerRequested),
          ...(previousStay ? { previousStay } : {}),
        }),
        updates.wcShowerRequested ? 1 : 0,
        updates.refundablePolicyType,
        updates.arrivalLessThan24h ? 1 : 0,
        JSON.stringify(updates.baseRateSnapshot),
        updates.baseAmount,
        updates.touristTaxAmount,
        updates.optionsAmount,
        updates.guestSurchargeAmount || 0,
        updates.longStayDiscountAmount,
        updates.nonRefundableDiscountAmount,
        updates.weeklyStayDiscountAmount || 0,
        updates.paymentFeeAmount,
        updates.totalAmount,
        updates.status,
        nowIso,
        reservationId,
      ),
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET
            start_date = ?,
            end_date = ?,
            status = ?,
            updated_at = ?
          WHERE reservation_id = ?
        `,
      )
      .bind(
        blockStart,
        blockEnd,
        updates.calendarBlockStatus,
        nowIso,
        reservationId,
      ),
  ]);
}

export async function cancelReservation(env, reservationId) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `
          UPDATE reservations
          SET status = 'cancelled', updated_at = ?
          WHERE id = ?
        `,
      )
      .bind(nowIso, reservationId),
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET status = 'released', updated_at = ?
          WHERE reservation_id = ?
        `,
      )
      .bind(nowIso, reservationId),
    // Une réservation annulée ne garde pas de lien de gestion actif : les
    // liens existants renvoient « Unknown or expired booking link ».
    db
      .prepare(
        `
          UPDATE booking_tokens
          SET revoked_at = ?
          WHERE reservation_id = ?
            AND purpose = 'manage_booking'
            AND revoked_at IS NULL
        `,
      )
      .bind(nowIso, reservationId),
  ]);
}

// `skipReservationIds` : réservations dont le hold doit être prolongé d'un
// cycle au lieu d'être libéré. Utilisé par la maintenance des holds quand le
// statut réel du checkout n'a pas pu être vérifié chez SumUp (panne API) :
// libérer des dates peut-être payées coûte une réservation, attendre 20 min
// de plus ne coûte rien.
export async function releaseExpiredPendingPayments(env, options = {}) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();
  const cutoff = new Date(Date.now() - pendingHoldMinutes(env) * 60 * 1000).toISOString();
  const skipReservationIds = Array.from(new Set((options.skipReservationIds || []).filter(Boolean)));

  // Identifie d'abord les réservations affectées pour pouvoir notifier
  // ensuite (emails / logs) depuis l'appelant.
  const affected = await db
    .prepare(
      `
        SELECT
          reservations.id AS reservation_id,
          reservations.status AS reservation_status,
          calendar_blocks.id AS block_id
        FROM calendar_blocks
        INNER JOIN reservations ON reservations.id = calendar_blocks.reservation_id
        WHERE calendar_blocks.status = 'pending_payment'
          AND calendar_blocks.created_at < ?
          AND reservations.status IN ('pending_payment', 'pending_adjustment_payment')
      `,
    )
    .bind(cutoff)
    .all();

  const rows = resultsOrEmpty(affected).filter(
    (row) => !skipReservationIds.includes(row.reservation_id),
  );
  const expiredInitial = rows
    .filter((row) => row.reservation_status === "pending_payment")
    .map((row) => row.reservation_id);
  const expiredInitialBlockIds = rows
    .filter((row) => row.reservation_status === "pending_payment")
    .map((row) => row.block_id);
  const unpaidAdjustments = rows
    .filter((row) => row.reservation_status === "pending_adjustment_payment")
    .map((row) => row.reservation_id);
  const inPlaceholders = (ids) => ids.map(() => "?").join(", ");

  const statements = [];

  if (expiredInitial.length > 0) {
    // Marque la réservation comme expirée (le client peut encore reprendre le
    // paiement depuis son lien, avec revérification) et libère le bloc.
    // IMPORTANT : dans un batch D1 (transaction), chaque instruction voit les
    // modifications des instructions précédentes. Les WHERE ci-dessous se
    // basent donc sur les identifiants détectés AVANT la transaction, jamais
    // sur un sous-requête du statut du bloc (sinon la mise à jour de la
    // réservation ne matche plus rien une fois le bloc passé en 'released').
    statements.push(
      db
        .prepare(
          `
            UPDATE reservations
            SET status = 'payment_expired', updated_at = ?, remarks = TRIM(COALESCE(remarks, '') || ?)
            WHERE id IN (${inPlaceholders(expiredInitial)})
              AND status = 'pending_payment'
          `,
        )
        .bind(nowIso, "\n[automatic_release] Payment hold expired; dates released.", ...expiredInitial),
      db
        .prepare(
          `
            UPDATE calendar_blocks
            SET status = 'released', updated_at = ?
            WHERE id IN (${inPlaceholders(expiredInitialBlockIds)})
              AND status = 'pending_payment'
          `,
        )
        .bind(nowIso, ...expiredInitialBlockIds),
    );
  }

  // Blocs orphelins (sans réservation) laissés en pending_payment.
  statements.push(
    db
      .prepare(
        `
          UPDATE calendar_blocks
          SET status = 'released', updated_at = ?
          WHERE status = 'pending_payment'
            AND created_at < ?
            AND reservation_id IS NULL
        `,
      )
      .bind(nowIso, cutoff),
  );

  await db.batch(statements);

  // Compléments impayés : c'est l'appelant qui rétablit chaque séjour
  // (`dropUnpaidChange`), avec journal et e-mail.
  return {
    expiredInitial,
    unpaidAdjustments,
  };
}

export async function renewPendingPaymentHold(env, reservationId) {
  // Relance la fenêtre de hold d'un bloc en attente de paiement (reprise de
  // paiement). Réinitialise `created_at` pour que la requête de conflit et le
  // job de libération reccommencent un cycle complet.
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `
        UPDATE calendar_blocks
        SET created_at = ?, updated_at = ?, status = 'pending_payment'
        WHERE reservation_id = ?
      `,
    )
    .bind(nowIso, nowIso, reservationId)
    .run();
}

export async function getExpiringPendingPaymentReservations(env, withinMinutes) {
  const db = requireDb(env);
  const holdMinutes = pendingHoldMinutes(env);
  // La fenêtre de rappel est bornée à la durée du hold : un rappel ne vise
  // que les holds dont l'expiration est proche, jamais tous les en attente.
  const windowMinutes = Math.max(
    1,
    Math.min(holdMinutes, Math.round(Number(withinMinutes || 20))),
  );
  const oldestWindow = new Date(
    Date.now() - Math.max(0, holdMinutes - windowMinutes) * 60 * 1000,
  ).toISOString();
  const cutoff = new Date(Date.now() - holdMinutes * 60 * 1000).toISOString();

  const { results } = await db
    .prepare(
      `
        SELECT
          reservations.*,
          calendar_blocks.created_at AS hold_created_at
        FROM reservations
        INNER JOIN calendar_blocks ON calendar_blocks.reservation_id = reservations.id
        WHERE reservations.status = 'pending_payment'
          AND calendar_blocks.status = 'pending_payment'
          AND calendar_blocks.created_at >= ?
          AND calendar_blocks.created_at < ?
      `,
    )
    .bind(cutoff, oldestWindow)
    .all();

  return results || [];
}

function resultsOrEmpty(result) {
  return result && result.results ? result.results : [];
}

export async function insertEmailLog(env, emailLog) {
  const db = requireDb(env);
  await db
    .prepare(
      `
        INSERT INTO email_logs (
          id, reservation_id, email_type, recipient, status, provider_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
    )
    .bind(
      crypto.randomUUID(),
      emailLog.reservationId || null,
      emailLog.emailType,
      emailLog.recipient,
      emailLog.status,
      emailLog.providerMessageId || null,
      new Date().toISOString(),
    )
    .run();
}

export async function hasSuccessfulEmailLog(env, reservationId, emailType, recipient) {
  const db = requireDb(env);
  const record = await db
    .prepare(
      `
        SELECT id
        FROM email_logs
        WHERE reservation_id = ?
          AND email_type = ?
          AND recipient = ?
          AND status = 'sent'
        LIMIT 1
      `,
    )
    .bind(reservationId, emailType, recipient)
    .first();

  return Boolean(record);
}

export async function hasSuccessfulEmailLogForDate(env, reservationId, emailType, recipient, targetDate) {
  const db = requireDb(env);
  const record = await db
    .prepare(
      `
        SELECT id
        FROM email_logs
        WHERE reservation_id = ?
          AND email_type = ?
          AND recipient = ?
          AND status = 'sent'
          AND substr(created_at, 1, 10) = ?
        LIMIT 1
      `,
    )
    .bind(reservationId, emailType, recipient, targetDate)
    .first();

  return Boolean(record);
}

// E-mails transactionnels dont la remise réelle n'est pas encore connue.
// `status = 'sent'` ne garantit que l'acceptation par Resend : le bounce ou la
// plainte arrive après coup (voir la migration 0017). Le job
// `runEmailDeliveryCheck` interroge l'API Resend pour ces lignes puis renseigne
// `delivery_status`.
// Dégrade proprement (liste vide) tant que la migration 0017 n'est pas
// appliquée, pour ne jamais casser l'admin ni le cron.
export async function listEmailLogsPendingDeliveryCheck(env, { lookbackHours = 72, limit = 25 } = {}) {
  const db = requireDb(env);

  try {
    const cutoff = new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
    const { results } = await db
      .prepare(
        `
          SELECT id, reservation_id, email_type, recipient, provider_message_id, created_at
          FROM email_logs
          WHERE status = 'sent'
            AND delivery_status IS NULL
            AND provider_message_id IS NOT NULL
            AND provider_message_id <> ''
            AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT ?
        `,
      )
      .bind(cutoff, limit)
      .all();

    return results || [];
  } catch (error) {
    console.error("Failed to list email logs pending delivery check:", error);
    return [];
  }
}

export async function setEmailDeliveryStatus(env, emailLogId, deliveryStatus) {
  const db = requireDb(env);

  try {
    await db
      .prepare(
        `
          UPDATE email_logs
          SET delivery_status = ?, delivery_checked_at = ?
          WHERE id = ?
        `,
      )
      .bind(deliveryStatus, new Date().toISOString(), emailLogId)
      .run();

    return true;
  } catch (error) {
    console.error("Failed to store email delivery status:", error);
    return false;
  }
}

// Derniers e-mails envoyés, pour l'onglet réservations de l'admin : l'hôte doit
// voir d'un coup d'œil si l'e-mail d'arrivée a été remis, rejeté ou plaint.
// `options.reservationId` restreint la liste à une réservation (panneau
// « History » des détails de réservation).
export async function listRecentEmailLogs(env, limit = 60, options = {}) {
  const db = requireDb(env);
  const reservationId = options.reservationId ? String(options.reservationId) : null;

  const run = async (selectDelivery) => {
    const { results } = await db
      .prepare(
        `
          SELECT
            email_logs.id,
            email_logs.reservation_id,
            email_logs.email_type,
            email_logs.recipient,
            email_logs.status,${selectDelivery ? "\n            email_logs.delivery_status," : ""}
            email_logs.provider_message_id,
            email_logs.created_at,
            reservations.public_reference
          FROM email_logs
          LEFT JOIN reservations ON reservations.id = email_logs.reservation_id
          WHERE email_logs.reservation_id IS NOT NULL
            ${reservationId ? "AND email_logs.reservation_id = ?" : ""}
          ORDER BY email_logs.created_at DESC
          LIMIT ?
        `,
      )
      .bind(...(reservationId ? [reservationId] : []), limit)
      .all();

    return results || [];
  };

  try {
    return await run(true);
  } catch (error) {
    // Migration 0017 pas encore appliquée : on renvoie l'historique sans l'état
    // de remise plutôt que de casser l'admin.
    console.error("Failed to list recent email logs (falling back):", error);
    try {
      return await run(false);
    } catch (fallbackError) {
      console.error("Failed to list recent email logs:", fallbackError);
      return [];
    }
  }
}

export async function getArrivalReservationsForDate(env, isoDate) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          reservations.*,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.check_in_date = ?
          AND reservations.status IN ('confirmed', 'modified', 'refund_due', 'pending_refund')
        ORDER BY reservations.check_in_date ASC, reservations.public_reference ASC
      `,
    )
    .bind(isoDate)
    .all();

  return results || [];
}

export async function getDepartureReservationsForDate(env, isoDate) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          reservations.*,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.check_out_date = ?
          AND reservations.status IN ('confirmed', 'modified', 'refund_due', 'pending_refund')
          AND reservations.unit_type = 'studio'
        ORDER BY reservations.check_out_date ASC, reservations.public_reference ASC
      `,
    )
    .bind(isoDate)
    .all();

  return results || [];
}

export async function getReviewRequestReservationsForDate(env, isoDate) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          reservations.*,
          rentable_units.unit_type,
          rentable_units.display_name AS unit_display_name
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        WHERE reservations.check_out_date = ?
          AND reservations.status IN ('confirmed', 'modified', 'refund_due', 'pending_refund')
        ORDER BY reservations.check_out_date ASC, reservations.public_reference ASC
      `,
    )
    .bind(isoDate)
    .all();

  return results || [];
}

const ADMIN_RESERVATION_STATUS_GROUPS = {
  // Réservations confirmées et payées : ce que l'hôte prépare (vue par défaut).
  active: ["confirmed", "modified"],
  // Statuts nécessitant une action humaine : paiement en attente, remboursements dus.
  attention: ["pending_payment", "refund_due", "pending_refund", "conflict_refund_due"],
  // Terminées ou libérées automatiquement : plus rien à faire.
  closed: ["payment_expired", "cancelled"],
};

export async function listAdminReservations(env, options = {}) {
  const db = requireDb(env);
  const limit = Math.min(300, Math.max(1, Number(options.limit || 100)));
  const scope = options.scope || "upcoming";
  const statusGroup = options.statusGroup || "active";
  const unitCode = options.unitCode || null;
  const todayIso = options.todayIso || null;

  const conditions = [];
  const binds = [];

  if (scope === "upcoming" && todayIso) {
    conditions.push("reservations.check_out_date >= ?");
    binds.push(todayIso);
  } else if (scope === "past" && todayIso) {
    conditions.push("reservations.check_out_date < ?");
    binds.push(todayIso);
  }

  if (unitCode) {
    conditions.push("reservations.unit_code = ?");
    binds.push(unitCode);
  }

  const group = ADMIN_RESERVATION_STATUS_GROUPS[statusGroup];
  if (group) {
    conditions.push(`reservations.status IN (${group.map(() => "?").join(", ")})`);
    binds.push(...group);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  // À venir : séjour en cours / prochaine arrivée la plus proche de la date
  // actuelle en premier. Passé et tout : plus récent d'abord.
  const orderBy =
    scope === "upcoming"
      ? "reservations.check_in_date ASC, reservations.created_at ASC"
      : "reservations.check_in_date DESC, reservations.created_at DESC";

  const { results } = await db
    .prepare(
      `
        SELECT
          reservations.id,
          reservations.public_reference,
          reservations.unit_code,
          reservations.status,
          reservations.guest_first_name,
          reservations.guest_last_name,
          reservations.guest_email,
          reservations.guest_phone,
          reservations.guest_mobile_phone,
          reservations.guest_address_street,
          reservations.guest_address_zip,
          reservations.guest_address_city,
          reservations.guest_address_country,
          reservations.guest_date_of_birth,
          reservations.guest_nationality,
          reservations.guest_id_document_number,
          reservations.additional_guests_json,
          reservations.remarks,
          reservations.locale,
          reservations.vehicle_type,
          reservations.vehicle_length_m,
          reservations.adults,
          reservations.children,
          reservations.infants,
          reservations.created_at,
          reservations.check_in_date,
          reservations.check_out_date,
          reservations.total_amount,
          reservations.currency,
          reservations.refundable_policy_type,
          reservations.wc_shower_requested,
          reservations.wc_shower_confirmed,
          rentable_units.display_name AS unit_display_name,
          (
            SELECT payments.status
            FROM payments
            WHERE payments.reservation_id = reservations.id
            ORDER BY payments.created_at DESC
            LIMIT 1
          ) AS payment_status
        FROM reservations
        LEFT JOIN rentable_units ON rentable_units.id = reservations.unit_id
        ${whereClause}
        ORDER BY ${orderBy}
        LIMIT ?
      `,
    )
    .bind(...binds, limit)
    .all();

  return results || [];
}

export async function anonymizeExpiredGuestSensitiveData(env, cutoffDate) {
  // Conformité LPD / RGPD : les données sensibles du voyageur (n° de pièce
  // d'identité, nationalité, date de naissance) ne sont conservées que le
  // temps nécessaire à l'obligation légale d'enregistrement des voyageurs.
  // Après la période de conservation configurée, ces colonnes sont mises à
  // NULL (les données de réservation / facturation restent conservées pour
  // les obligations comptables).
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  const result = await db
    .prepare(
      `
        UPDATE reservations
        SET
          guest_id_document_number = NULL,
          guest_nationality = NULL,
          guest_date_of_birth = NULL,
          updated_at = ?
        WHERE check_out_date < ?
          AND (
            guest_id_document_number IS NOT NULL
            OR guest_nationality IS NOT NULL
            OR guest_date_of_birth IS NOT NULL
          )
      `,
    )
    .bind(nowIso, cutoffDate)
    .run();

  return {
    cutoffDate,
    anonymized: Number(result?.meta?.changes || 0),
  };
}

export async function listUnitsForAdmin(env) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          id,
          code,
          unit_type,
          display_name,
          default_base_rate,
          settings_json,
          google_calendar_id,
          is_active
        FROM rentable_units
        ORDER BY display_name ASC
      `,
    )
    .all();

  return (results || []).map((unit) => ({
    ...unit,
    settings: unit.settings_json ? JSON.parse(unit.settings_json) : {},
  }));
}

export async function listCalendarHealthForAdmin(env) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          external_calendar_sources.id,
          external_calendar_sources.unit_id,
          external_calendar_sources.source_code,
          external_calendar_sources.import_url,
          external_calendar_sources.export_feed_token,
          external_calendar_sources.is_reference,
          external_calendar_sources.last_synced_at,
          rentable_units.code AS unit_code,
          rentable_units.display_name AS unit_display_name,
          (
            SELECT sync_logs.status
            FROM sync_logs
            WHERE sync_logs.unit_id = external_calendar_sources.unit_id
              AND sync_logs.sync_type = external_calendar_sources.source_code || '_ics_import'
            ORDER BY sync_logs.created_at DESC
            LIMIT 1
          ) AS last_status,
          (
            SELECT sync_logs.message
            FROM sync_logs
            WHERE sync_logs.unit_id = external_calendar_sources.unit_id
              AND sync_logs.sync_type = external_calendar_sources.source_code || '_ics_import'
            ORDER BY sync_logs.created_at DESC
            LIMIT 1
          ) AS last_message,
          (
            SELECT sync_logs.created_at
            FROM sync_logs
            WHERE sync_logs.unit_id = external_calendar_sources.unit_id
              AND sync_logs.sync_type = external_calendar_sources.source_code || '_ics_import'
            ORDER BY sync_logs.created_at DESC
            LIMIT 1
          ) AS last_log_at,
          (
            SELECT COUNT(*)
            FROM calendar_blocks
            WHERE calendar_blocks.unit_id = external_calendar_sources.unit_id
              AND calendar_blocks.source = external_calendar_sources.source_code || '_' || external_calendar_sources.source_kind
              AND calendar_blocks.external_uid IS NOT NULL
              AND calendar_blocks.status IN ('active', 'confirmed')
              AND calendar_blocks.end_date >= date('now')
          ) AS future_block_count
        FROM external_calendar_sources
        INNER JOIN rentable_units ON rentable_units.id = external_calendar_sources.unit_id
        WHERE external_calendar_sources.source_kind = 'ics'
          AND external_calendar_sources.is_active = 1
          AND rentable_units.is_active = 1
        ORDER BY rentable_units.display_name ASC, external_calendar_sources.source_code ASC
      `,
    )
    .all();

  return (results || []).map((row) => ({
    ...row,
    import_url: redactSecret(row.import_url),
    export_feed_token: redactSecret(row.export_feed_token),
  }));
}

export async function listOperationalJobHealth(env) {
  const db = requireDb(env);
  const { results } = await db
    .prepare(
      `
        SELECT
          sync_type,
          status,
          message,
          payload_summary,
          created_at
        FROM sync_logs
        WHERE sync_type IN ('calendar_sync_job', 'arrival_email_job', 'calendar_source_validation')
        ORDER BY created_at DESC
      `,
    )
    .all();

  const latestByType = new Map();
  for (const row of results || []) {
    if (!latestByType.has(row.sync_type)) {
      latestByType.set(row.sync_type, row);
    }
  }

  return {
    calendarSyncJob: latestByType.get("calendar_sync_job") || null,
    arrivalEmailJob: latestByType.get("arrival_email_job") || null,
    calendarValidationJob: latestByType.get("calendar_source_validation") || null,
  };
}

export async function listRatePeriods(env, unitCode = null) {
  const db = requireDb(env);
  const sql = unitCode
    ? `
        SELECT
          rate_periods.id,
          rate_periods.unit_id,
          rate_periods.start_date,
          rate_periods.end_date,
          rate_periods.nightly_base_rate,
          rate_periods.label,
          rate_periods.priority,
          rate_periods.is_active,
          rentable_units.code AS unit_code,
          rentable_units.display_name AS unit_display_name
        FROM rate_periods
        LEFT JOIN rentable_units ON rentable_units.id = rate_periods.unit_id
        WHERE rentable_units.code = ?
        ORDER BY rate_periods.start_date ASC, rate_periods.priority DESC
      `
    : `
        SELECT
          rate_periods.id,
          rate_periods.unit_id,
          rate_periods.start_date,
          rate_periods.end_date,
          rate_periods.nightly_base_rate,
          rate_periods.label,
          rate_periods.priority,
          rate_periods.is_active,
          rentable_units.code AS unit_code,
          rentable_units.display_name AS unit_display_name
        FROM rate_periods
        LEFT JOIN rentable_units ON rentable_units.id = rate_periods.unit_id
        ORDER BY rentable_units.display_name ASC, rate_periods.start_date ASC, rate_periods.priority DESC
      `;
  const query = unitCode ? db.prepare(sql).bind(unitCode) : db.prepare(sql);
  const { results } = await query.all();
  return results || [];
}

export async function upsertRatePeriod(env, ratePeriod) {
  const db = requireDb(env);
  const id = ratePeriod.id || crypto.randomUUID();
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `
        INSERT INTO rate_periods (
          id, unit_id, start_date, end_date, nightly_base_rate, label, priority, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          unit_id = excluded.unit_id,
          start_date = excluded.start_date,
          end_date = excluded.end_date,
          nightly_base_rate = excluded.nightly_base_rate,
          label = excluded.label,
          priority = excluded.priority,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at
      `,
    )
    .bind(
      id,
      ratePeriod.unitId,
      ratePeriod.startDate,
      ratePeriod.endDate,
      ratePeriod.nightlyBaseRate,
      ratePeriod.label || null,
      ratePeriod.priority ?? 100,
      ratePeriod.isActive ? 1 : 0,
      nowIso,
      nowIso,
    )
    .run();

  return id;
}

export async function deleteRatePeriod(env, ratePeriodId) {
  const db = requireDb(env);
  const result = await db
    .prepare(
      `
        DELETE FROM rate_periods
        WHERE id = ?
      `,
    )
    .bind(ratePeriodId)
    .run();

  return result?.meta?.changes ?? 0;
}

export async function updateUnitSettings(env, unitId, settings) {
  const db = requireDb(env);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `
        UPDATE rentable_units
        SET settings_json = ?, updated_at = ?
        WHERE id = ?
      `,
    )
    .bind(JSON.stringify(settings || {}), nowIso, unitId)
    .run();
}

export async function listRecentSyncLogs(env, limit = 20, options = {}) {
  const db = requireDb(env);
  const reservationId = options.reservationId ? String(options.reservationId) : null;

  const run = (withReservationId) => {
    const filters = [];
    const bindings = [];

    if (reservationId) {
      // Repli pré-migration : l'id n'est alors présent que dans le payload JSON.
      // `json_valid` évite qu'un payload illisible ne fasse échouer la requête.
      filters.push(
        withReservationId
          ? "sync_logs.reservation_id = ?"
          : "CASE WHEN json_valid(sync_logs.payload_summary) THEN json_extract(sync_logs.payload_summary, '$.reservationId') END = ?",
      );
      bindings.push(reservationId);
    }

    return db
      .prepare(
        `
          SELECT
            sync_logs.id,${withReservationId ? "\n            sync_logs.reservation_id," : ""}
            sync_logs.sync_type,
            sync_logs.status,
            sync_logs.message,
            sync_logs.payload_summary,
            sync_logs.created_at,
            rentable_units.code AS unit_code,
            rentable_units.display_name AS unit_display_name
          FROM sync_logs
          LEFT JOIN rentable_units ON rentable_units.id = sync_logs.unit_id
          ${filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : ""}
          ORDER BY sync_logs.created_at DESC
          LIMIT ?
        `,
      )
      .bind(...bindings, limit)
      .all();
  };

  let results;
  try {
    ({ results } = await run(true));
  } catch (error) {
    if (!/reservation_id/i.test(error?.message || "")) {
      throw error;
    }

    ({ results } = await run(false));
  }

  return (results || []).map((row) => ({
    id: row.id,
    reservation_id: row.reservation_id || reservationId || null,
    sync_type: row.sync_type,
    status: row.status,
    message: row.message,
    payload_summary: row.payload_summary || null,
    created_at: row.created_at,
    unit_code: row.unit_code,
    unit_display_name: row.unit_display_name,
  }));
}
