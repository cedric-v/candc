/**
 * Price and input-validation rules, checked amount by amount and field by
 * field. Expected prices are computed by hand from the published rules, never
 * from the code under test.
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { DEFAULT_UNITS } from "../functions/_lib/catalog.js";
import { addDays, getCurrentIsoDateInZone } from "../functions/_lib/date.js";
import { calculateQuoteFromResolvedUnit } from "../functions/_lib/pricing.js";
import { normalizeBookingInput, validateBookingInput } from "../functions/_lib/validation.js";

const TIME_ZONE = "Europe/Zurich";
const today = getCurrentIsoDateInZone(TIME_ZONE);
const parking = DEFAULT_UNITS.find((unit) => unit.code === "parking-space");
const studio = DEFAULT_UNITS.find((unit) => unit.code === "eco-studio");
const config = {
  touristTaxAdultChf: 3,
  wcShowerCleaningFeeChf: 10,
  paymentFeeRate: 0.025,
  paymentFeeFixedChf: 0.3,
  timeZone: TIME_ZONE,
  checkInTime: "15:00:00",
};

function quote(unit, nights, { rate = unit.defaultBaseRateChf, input = {}, settings = {}, configPatch = {}, arrival = addDays(today, 60) } = {}) {
  const rates = Array.isArray(rate) ? rate : Array(nights).fill(rate);
  return calculateQuoteFromResolvedUnit(
    { ...unit, settings: { ...unit.settings, ...settings } },
    rates.map((amount, index) => ({ date: addDays(arrival, index), rate: amount })),
    { unitCode: unit.code, checkInDate: arrival, checkOutDate: addDays(arrival, nights), adults: 1, children: 0, infants: 0, ...input },
    { ...config, ...configPatch },
  );
}

function assertAmounts(actual, expected, message) {
  const picked = Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]));
  assert.deepEqual(picked, expected, message);
}

function testFullBreakdown() {
  // 7 × 22 = 154 ; tax 2 × 3 × 7 = 42 ; WC 10 ; −10 % = −15.40 ;
  // −10 % of 138.60 = −13.86 → 176.74 ; fee 2.5 % + 0.30 = 4.72 → 181.46.
  assertAmounts(
    quote(parking, 7, { input: { adults: 2, wcShowerRequested: true, nonRefundableSelected: true } }),
    {
      nights: 7,
      currency: "CHF",
      baseAmount: 154,
      guestSurchargeAmount: 0,
      touristTaxAmount: 42,
      optionsAmount: 10,
      longStayDiscountAmount: 15.4,
      nonRefundableDiscountAmount: 13.86,
      weeklyStayDiscountAmount: 0,
      paymentFeeAmount: 4.72,
      totalAmount: 181.46,
      refundablePolicyType: "non_refundable",
      nonRefundableApplied: true,
      canSelectNonRefundableDiscount: true,
    },
    "Parking, 7 nights, every option",
  );

  // 4 × 96.50 = 386 ; (3−1) × 7 × 4 + 1 × 5 × 4 = 76 ; tax 3 × 3 × 4 = 36 ;
  // → 498 ; fee 12.75 → 510.75. Infants are free.
  assertAmounts(
    quote(studio, 4, { input: { adults: 3, children: 1, infants: 1 } }),
    {
      baseAmount: 386,
      guestSurchargeAmount: 76,
      touristTaxAmount: 36,
      optionsAmount: 0,
      longStayDiscountAmount: 0,
      nonRefundableDiscountAmount: 0,
      paymentFeeAmount: 12.75,
      totalAmount: 510.75,
      refundablePolicyType: "flexible_48h",
      nonRefundableApplied: false,
    },
    "Studio, 4 nights, 3 adults and 1 child",
  );
}

function testBaseRates() {
  assert.equal(quote(parking, 3, { rate: [22, 40, 40] }).baseAmount, 102, "Each night is charged at its own rate");
  assert.equal(quote(parking, 3, { rate: 33.335 }).baseAmount, 100.01, "Amounts are rounded to the cent");
}

function testLongStayTiers() {
  for (const unit of [parking, studio]) {
    for (const [nights, rate] of [[6, 0], [7, 0.1], [15, 0.1], [16, 0.2], [29, 0.2], [30, 0.25], [59, 0.25], [60, 0.3]]) {
      const result = quote(unit, nights, { rate: 100 });
      assert.equal(result.appliedLongStayDiscountRate, rate, `${unit.code}: rate for ${nights} nights`);
      assert.equal(result.longStayDiscountAmount, Math.round(nights * 100 * rate), `${unit.code}: discount for ${nights} nights`);
    }
  }
  assert.equal(quote(parking, 60, { settings: { longStayDiscountTiers: undefined } }).longStayDiscountAmount, 0, "No tier, no discount");
  // 7 × 96.50 + 7 × 7 = 724.50 : the extra guest is discounted too, never the tourist tax.
  assert.equal(quote(studio, 7, { input: { adults: 2 } }).longStayDiscountAmount, 72.45, "Discount base includes guest surcharges");
}

// The prices printed at the top of the studio and parking pages are static
// texts: recompute them so that a rate, tier or fee change cannot leave a wrong
// price online.
function testAnnouncedPrices() {
  const translations = JSON.parse(readFileSync(new URL("../src/_data/translations.json", import.meta.url), "utf8"));
  const total = (unit, nights, settings) => quote(unit, nights, { settings, configPatch: { paymentFeeFixedChf: 0 } }).totalAmount;
  const cleaning = { cleaningFeeChf: 64, cleaningFeeThresholdNights: 5 }; // migration 0005
  const touristTax = studio.settings.adultTouristTaxChf;
  const studioNightly = total(studio, 5, cleaning) / 5;
  // "99 CHF + 3 CHF tourist tax" must round the real price up, never down.
  assert.equal(Math.ceil(studioNightly - touristTax), 99, "Studio headline price");
  assert.ok(studioNightly <= 99 + touristTax, "The guest never pays more than announced");

  const locales = Object.keys(translations);
  assert.equal(locales.length, 7);
  for (const locale of locales) {
    const chf = (amount) => `${amount.toFixed(2).replace(".", locale === "en" ? "." : ",")} CHF`;
    const { studio: studioTexts, parking: parkingTexts } = translations[locale];
    const expected = [
      [studioTexts.priceFrom, "99 CHF"],
      [studioTexts.priceDetail, `${touristTax} CHF`],
      [studioTexts.priceTotalNote, chf(total(studio, 4, cleaning))],
      [parkingTexts.priceFrom, chf(total(parking, 1))],
      [parkingTexts.longStayPrice, chf(total(parking, 7) / 7)],
      [parkingTexts.longStayPrice, chf(total(parking, 30) / 30)],
    ];
    for (const [text, amount] of expected) {
      assert.ok(text.includes(amount), `${locale}: "${text}" must show ${amount}`);
    }
  }
}

function testWcShowerOption() {
  const wc = (nights, options = {}) => quote(parking, nights, { input: { wcShowerRequested: true }, ...options }).optionsAmount;
  assert.equal(wc(1), 10, "One night pays one week");
  assert.equal(wc(7), 10, "Seven nights still pay one week");
  assert.equal(wc(8), 20, "The eighth night starts a second week");
  assert.equal(wc(3, { settings: { wcShowerCleaningFeeChf: 12.5 } }), 12.5, "The unit fee wins over the default");
  assert.equal(
    wc(3, { settings: { wcShowerCleaningFeeChf: undefined }, configPatch: { wcShowerCleaningFeeChf: 11 } }),
    11,
    "Without a unit fee the default applies",
  );
  assert.equal(quote(parking, 3).optionsAmount, 0, "Not requested, not charged");

  const refused = quote(studio, 4, { settings: { wcShowerCleaningFeeChf: 10 }, input: { wcShowerRequested: true } });
  assert.equal(refused.optionsAmount, 0, "A unit without the option never charges it");
  assert.equal(refused.appliedOptions.wcShowerRequested, false, "A unit without the option never records it");
  assert.equal(
    wc(3, { settings: { allowsWcShowerOption: undefined } }),
    10,
    "The option is allowed unless the unit refuses it",
  );
  assert.equal(
    wc(2, { settings: { cleaningFeeChf: 64, cleaningFeeThresholdNights: 5 } }),
    74,
    "WC access and short-stay cleaning add up",
  );
}

function testTouristTax() {
  assert.equal(quote(parking, 2, { input: { adults: 2, children: 3, infants: 1 } }).touristTaxAmount, 12, "Adults only");
  assert.equal(quote(parking, 2, { settings: { adultTouristTaxChf: 4.5 } }).touristTaxAmount, 9, "Unit tax wins");
  assert.equal(
    quote(parking, 2, { settings: { adultTouristTaxChf: undefined }, configPatch: { touristTaxAdultChf: 5 } }).touristTaxAmount,
    10,
    "Default tax applies without a unit tax",
  );
  assert.equal(quote(parking, 2, { settings: { adultTouristTaxChf: 0 } }).touristTaxAmount, 0, "A zero unit tax is respected");
}

function testNonRefundableDiscount() {
  const discount = (settings) => quote(parking, 2, { settings, input: { nonRefundableSelected: true } }).nonRefundableDiscountAmount;
  assert.equal(discount({ nonRefundableDiscountRate: 0.2 }), 8.8, "Unit rate applies");
  assert.equal(discount({ nonRefundableDiscountRate: undefined }), 4.4, "Default rate is 10 %");
  assert.equal(discount({ nonRefundableDiscountRate: 0 }), 0, "A zero rate is respected");

  const lastMinute = quote(parking, 2, { arrival: today, input: { nonRefundableSelected: true } });
  // 44 + tax 6 = 50 ; fee 1.55 → 51.55.
  assertAmounts(
    lastMinute,
    { arrivalLessThan24h: true, nonRefundableDiscountAmount: 0, refundablePolicyType: "non_refundable", totalAmount: 51.55 },
    "Arrival today: non-refundable, at full price",
  );
}

const validInput = {
  unitCode: "parking-space",
  checkInDate: addDays(today, 10),
  checkOutDate: addDays(today, 12),
  vehicleType: "van",
  vehicleLengthM: 5.5,
  adults: 2,
  children: 0,
  infants: 0,
  remarks: "",
  guestFirstName: "Ada",
  guestLastName: "Test",
  guestEmail: "ada@example.test",
  guestMobilePhone: "+41 79 123 45 67",
  guestAddressStreet: "Rue du Test 1",
  guestAddressZip: "1700",
  guestAddressCity: "Fribourg",
  guestAddressCountry: "CH",
  guestDateOfBirth: "1990-02-28",
  guestNationality: "CH",
  additionalGuests: [],
};

function fieldsInError(patch, options = {}) {
  return validateBookingInput(
    { ...validInput, ...patch },
    { requireGuestInfo: true, unit: parking, timeZone: TIME_ZONE, ...options },
  ).map((error) => error.field);
}

function testValidationAccepts() {
  const accepted = {
    "the reference input": {},
    "arrival today": { checkInDate: today },
    "one night": { checkOutDate: addDays(today, 11) },
    "no vehicle length": { vehicleLengthM: null },
    "20 m vehicle": { vehicleLengthM: 20 },
    "20 adults": { adults: 20 },
    "20 children and infants": { children: 20, infants: 20 },
    "remarks at the limit": { remarks: "x".repeat(2000) },
    "names at the limit": { guestFirstName: "x".repeat(120), guestLastName: "x".repeat(120) },
    "address at the limit": {
      guestAddressStreet: "x".repeat(200),
      guestAddressZip: "x".repeat(20),
      guestAddressCity: "x".repeat(100),
      guestAddressCountry: "x".repeat(100),
    },
    "born today": { guestDateOfBirth: today },
    "leap day": { guestDateOfBirth: "2000-02-29" },
    "foreigner with an ID": { guestNationality: "FR", guestIdDocumentNumber: "x".repeat(50) },
    "a named companion": { additionalGuests: [{ firstName: "Bob", lastName: "Test" }] },
    "7-digit phone": { guestMobilePhone: "1234567" },
    "15-digit phone": { guestMobilePhone: "+123456789012345" },
  };
  for (const [name, patch] of Object.entries(accepted)) {
    assert.deepEqual(fieldsInError(patch), [], `Should be accepted: ${name}`);
  }
}

function testValidationRejects() {
  const past = addDays(today, -1);
  const rejected = [
    ["missing unit", { unitCode: " " }, "unitCode"],
    ["malformed arrival", { checkInDate: "10/01/2027" }, "checkInDate"],
    ["malformed departure", { checkOutDate: undefined }, "checkOutDate"],
    ["departure on arrival day", { checkOutDate: validInput.checkInDate }, "checkOutDate"],
    ["departure before arrival", { checkOutDate: addDays(today, 9) }, "checkOutDate"],
    ["arrival in the past", { checkInDate: past }, "checkInDate"],
    ["unknown vehicle", { vehicleType: "truck" }, "vehicleType"],
    ["missing vehicle", { vehicleType: "" }, "vehicleType"],
    ["zero-length vehicle", { vehicleLengthM: 0 }, "vehicleLengthM"],
    ["non-numeric vehicle length", { vehicleLengthM: Number.NaN }, "vehicleLengthM"],
    ["vehicle too long", { vehicleLengthM: 20.1 }, "vehicleLengthM"],
    ["no adult", { adults: 0, children: 2 }, "adults"],
    ["fractional adults", { adults: 1.5 }, "adults"],
    ["too many adults", { adults: 21 }, "adults"],
    ["negative children", { children: -1 }, "children"],
    ["too many children", { children: 21 }, "children"],
    ["negative infants", { infants: -1 }, "infants"],
    ["too many infants", { infants: 21 }, "infants"],
    ["remarks too long", { remarks: "x".repeat(2001) }, "remarks"],
    ["missing first name", { guestFirstName: " " }, "guestFirstName"],
    ["first name too long", { guestFirstName: "x".repeat(121) }, "guestFirstName"],
    ["missing last name", { guestLastName: "" }, "guestLastName"],
    ["last name too long", { guestLastName: "x".repeat(121) }, "guestLastName"],
    ["missing email", { guestEmail: "" }, "guestEmail"],
    ["email too long", { guestEmail: `${"x".repeat(250)}@a.ch` }, "guestEmail"],
    ["missing phone", { guestMobilePhone: "" }, "guestMobilePhone"],
    ["phone too long", { guestMobilePhone: `+41 ${" ".repeat(40)}791234567` }, "guestMobilePhone"],
    ["6-digit phone", { guestMobilePhone: "123456" }, "guestMobilePhone"],
    ["16-digit phone", { guestMobilePhone: "1234567890123456" }, "guestMobilePhone"],
    ["missing street", { guestAddressStreet: "" }, "guestAddressStreet"],
    ["street too long", { guestAddressStreet: "x".repeat(201) }, "guestAddressStreet"],
    ["missing ZIP", { guestAddressZip: "" }, "guestAddressZip"],
    ["ZIP too long", { guestAddressZip: "x".repeat(21) }, "guestAddressZip"],
    ["missing city", { guestAddressCity: "" }, "guestAddressCity"],
    ["city too long", { guestAddressCity: "x".repeat(101) }, "guestAddressCity"],
    ["missing country", { guestAddressCountry: "" }, "guestAddressCountry"],
    ["country too long", { guestAddressCountry: "x".repeat(101) }, "guestAddressCountry"],
    ["missing birth date", { guestDateOfBirth: "" }, "guestDateOfBirth"],
    ["impossible birth date", { guestDateOfBirth: "1990-02-30" }, "guestDateOfBirth"],
    ["future birth date", { guestDateOfBirth: addDays(today, 1) }, "guestDateOfBirth"],
    ["missing nationality", { guestNationality: "", guestIdDocumentNumber: "X1" }, "guestNationality"],
    ["nationality too long", { guestNationality: "x".repeat(101), guestIdDocumentNumber: "X1" }, "guestNationality"],
    ["foreigner without an ID", { guestNationality: "FR" }, "guestIdDocumentNumber"],
    ["ID too long", { guestNationality: "FR", guestIdDocumentNumber: "x".repeat(51) }, "guestIdDocumentNumber"],
    ["additional guests not a list", { additionalGuests: "Bob" }, "additionalGuests"],
    ["more names than travellers", { adults: 1, additionalGuests: [{ firstName: "Bob", lastName: "Test" }] }, "additionalGuests"],
    ["additional guest without first name", { additionalGuests: [{ lastName: "T" }] }, "additionalGuests[0].firstName"],
    ["additional guest without last name", { additionalGuests: [{ firstName: "B" }] }, "additionalGuests[0].lastName"],
    ["additional first name too long", { additionalGuests: [{ firstName: "x".repeat(121), lastName: "T" }] }, "additionalGuests[0].firstName"],
    ["additional last name too long", { additionalGuests: [{ firstName: "B", lastName: "x".repeat(121) }] }, "additionalGuests[0].lastName"],
  ];
  for (const [name, patch, field] of rejected) {
    const fields = fieldsInError(patch);
    assert.ok(fields.length > 0 && fields.every((item) => item === field), `${name}: expected only ${field}, got [${fields}]`);
  }
}

function testValidationPerUnit() {
  const studioStay = { unitCode: "eco-studio", vehicleType: "", vehicleLengthM: null, checkOutDate: addDays(today, 14) };
  const forStudio = (patch) => fieldsInError({ ...studioStay, ...patch }, { unit: studio });
  assert.deepEqual(forStudio({}), [], "The studio needs no vehicle; 4 nights are enough");
  assert.deepEqual(forStudio({ checkOutDate: addDays(today, 13) }), ["checkOutDate"], "3 nights are too short for the studio");
  assert.deepEqual(forStudio({ children: 1, infants: 1 }), [], "4 travellers fit in the studio");
  assert.deepEqual(forStudio({ children: 1, infants: 2 }), ["guests"], "Infants count towards the occupancy");
  assert.deepEqual(fieldsInError({ vehicleType: "" }, { unit: null }), ["vehicleType"], "Parking needs a vehicle even without unit settings");

  const withoutGuestInfo = { requireGuestInfo: false };
  assert.deepEqual(
    fieldsInError({ vehicleType: "", guestFirstName: "", guestEmail: "", guestNationality: "" }, withoutGuestInfo),
    [],
    "A price request needs neither the vehicle nor the guest details",
  );
  assert.deepEqual(fieldsInError({ vehicleType: "truck" }, withoutGuestInfo), ["vehicleType"], "An unknown vehicle is always refused");
}

function testNormalization() {
  const normalized = normalizeBookingInput({
    unitCode: " eco-studio ",
    locale: "xx",
    adults: "2",
    vehicleLengthM: "6.2",
    guestEmail: " Ada@Example.TEST ",
    guestFirstName: " Ada ",
    guestLastName: 42,
    remarks: " hi ",
    additionalGuests: [{ firstName: " Bob ", lastName: null }],
    totalAmount: 1,
  });
  assert.equal(normalized.unitCode, "eco-studio");
  assert.equal(normalized.adults, 2);
  assert.equal(normalized.children, 0);
  assert.equal(normalized.infants, 0);
  assert.equal(normalized.vehicleLengthM, 6.2);
  assert.equal(normalized.guestEmail, "ada@example.test");
  assert.equal(normalized.guestFirstName, "Ada");
  assert.equal(normalized.guestLastName, "", "Non-text values are dropped");
  assert.equal(normalized.remarks, "hi");
  assert.deepEqual(normalized.additionalGuests, [{ firstName: "Bob", lastName: "" }]);
  assert.equal(normalized.acceptedTerms, false, "Terms are never accepted by default");
  assert.equal("totalAmount" in normalized, false, "A price sent by the browser is ignored");
  assert.equal(normalizeBookingInput({ vehicleLengthM: "" }).vehicleLengthM, null);
  assert.equal(normalizeBookingInput({}).unitCode, "parking-space");
}

testFullBreakdown();
testBaseRates();
testLongStayTiers();
testAnnouncedPrices();
testWcShowerOption();
testTouristTax();
testNonRefundableDiscount();
testValidationAccepts();
testValidationRejects();
testValidationPerUnit();
testNormalization();
console.log("Booking price and validation tests passed.");
