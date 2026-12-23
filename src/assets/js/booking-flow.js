(function () {
  const root = document.getElementById("booking-app");

  if (!root) {
    return;
  }

  const apiBase = root.dataset.apiBase || "/api/booking";
  const locale = root.dataset.locale || "fr";
  const unitCode = root.dataset.unitCode || "parking-space";
  const requiresVehicle = root.dataset.requiresVehicle === "true";
  const availabilityToolName = root.dataset.toolAvailabilityName || "check_parking_availability";
  const availabilityToolDescription =
    root.dataset.toolAvailabilityDescription || "Check whether the selected stay is available.";
  const quoteToolName = root.dataset.toolQuoteName || "quote_parking_stay";
  const quoteToolDescription =
    root.dataset.toolQuoteDescription || "Calculate a direct-booking quote for the selected stay.";
  const form = document.getElementById("booking-form");
  const submitButton = document.getElementById("booking-submit");
  const availabilityStatus = document.getElementById("booking-availability-status");
  const submitStatus = document.getElementById("booking-submit-status");
  const successCard = document.getElementById("booking-success-card");
  const successReference = document.getElementById("booking-success-reference");
  const successManageLink = document.getElementById("booking-success-manage-link");
  const successPaymentWrap = document.getElementById("booking-success-payment-link-wrap");
  const successPaymentLink = document.getElementById("booking-success-payment-link");
  const nonRefundableCheckbox = document.getElementById("booking-non-refundable");
  const calendarShell = document.querySelector(".booking-calendar-shell");
  const calendarGrid = document.getElementById("booking-calendar-grid");
  const calendarSync = document.getElementById("booking-calendar-sync");
  const calendarPrevButton = document.getElementById("booking-calendar-prev");
  const calendarNextButton = document.getElementById("booking-calendar-next");
  const calendarHelpText =
    document.querySelector(".booking-calendar-help")?.textContent?.trim() || "";

  const texts = {
    enterDates: root.dataset.msgEnterDates || "",
    checking: root.dataset.msgChecking || "",
    available: root.dataset.msgAvailable || "",
    unavailable: root.dataset.msgUnavailable || "",
    quoteError: root.dataset.msgQuoteError || "",
    reservationError: root.dataset.msgReservationError || "",
    config: root.dataset.msgConfig || "",
    created: root.dataset.msgCreated || "",
    redirecting: root.dataset.msgRedirecting || "",
    terms: root.dataset.msgTerms || "",
    summaryEmptyStay: root.dataset.msgSummaryEmptyStay || "",
    summaryPendingAmount: root.dataset.msgSummaryPendingAmount || "",
    nightSingular: root.dataset.msgNightSingular || "night",
    nightPlural: root.dataset.msgNightPlural || "nights",
    calendarPrev: root.dataset.msgCalendarPrev || "Previous month",
    calendarNext: root.dataset.msgCalendarNext || "Next month",
    calendarLastSyncPrefix: root.dataset.msgCalendarLastSyncPrefix || "Last Booking sync",
    calendarArrival: root.dataset.msgCalendarArrival || "Check-in",
    calendarDeparture: root.dataset.msgCalendarDeparture || "Check-out",
    calendarBlockedShort: root.dataset.msgCalendarBlockedShort || "Unavailable",
    minimumStayTemplate: root.dataset.msgMinStayTemplate || "Minimum stay: {nights} night(s).",
    minimumStayArrivalTemplate:
      root.dataset.msgMinStayArrivalTemplate ||
      "This arrival date does not allow the minimum stay of {nights} night(s).",
    complimentaryLabel: root.dataset.msgComplimentaryLabel || "Complimentary",
    guestLabel: root.dataset.msgGuestLabel || "Guest",
  };

  const fields = {
    checkInDate: form.elements.checkInDate,
    checkOutDate: form.elements.checkOutDate,
    adults: form.elements.adults,
    children: form.elements.children,
    infants: form.elements.infants,
    vehicleType: form.elements.vehicleType,
    wcShowerRequested: form.elements.wcShowerRequested,
    nonRefundableSelected: form.elements.nonRefundableSelected,
    guestFirstName: form.elements.guestFirstName,
    guestLastName: form.elements.guestLastName,
    guestEmail: form.elements.guestEmail,
    guestMobilePhone: form.elements.guestMobilePhone,
    guestDateOfBirth: form.elements.guestDateOfBirth,
    guestAddressStreet: form.elements.guestAddressStreet,
    guestAddressZip: form.elements.guestAddressZip,
    guestAddressCity: form.elements.guestAddressCity,
    guestAddressCountry: form.elements.guestAddressCountry,
    guestNationality: form.elements.guestNationality,
    guestIdDocumentNumber: form.elements.guestIdDocumentNumber,
    remarks: form.elements.remarks,
    acceptedTerms: form.elements.acceptedTerms,
  };

  const summary = {
    stayLabel: document.getElementById("booking-stay-label"),
    baseAmount: document.getElementById("booking-base-amount"),
    taxAmount: document.getElementById("booking-tax-amount"),
    guestSurcharge: document.getElementById("booking-guest-surcharge"),
    optionsAmount: document.getElementById("booking-options-amount"),
    longStayDiscount: document.getElementById("booking-long-stay-discount"),
    nonRefundableDiscount: document.getElementById("booking-non-refundable-discount"),
    paymentFee: document.getElementById("booking-payment-fee"),
    totalAmount: document.getElementById("booking-total-amount"),
  };

  const liveTotal = {
    containers: [
      document.getElementById("booking-inline-total"),
      document.getElementById("booking-total-bar"),
    ].filter(Boolean),
    amounts: document.querySelectorAll("[data-booking-live-total]"),
    stays: document.querySelectorAll("[data-booking-live-stay]"),
  };
  const trackedSteps = new Set();

  let latestQuote = null;
  let availabilityController = null;
  let quoteController = null;
  let calendarController = null;
  let currentMonthCursor = startOfMonth(new Date());
  let blockedDates = new Set();
  let nightlyRateByDate = new Map();
  let minimumStayNights = 1;
  let calendarDataState = "loading";
  const dayButtonsByKey = new Map();
  const webMcpController = supportsWebMcp() ? new AbortController() : null;

  initializeDateInputs();
  wireEvents();
  resetSummary();
  renderCalendars();
  loadCalendarAvailability();
  registerWebMcpTools();

  function initializeDateInputs() {
    const today = new Date();
    const minCheckIn = toDateInputValue(today);
    const minCheckOut = getDefaultCheckOutMin();

    fields.checkInDate.min = minCheckIn;
    fields.checkOutDate.min = minCheckOut;

    // Date of birth: left empty on purpose. A plausible default gets submitted
    // untouched and records a wrong identity; the required field asks instead.
    // Future dates and dates before 1900 cannot be selected.
    if (fields.guestDateOfBirth) {
      fields.guestDateOfBirth.max = minCheckIn;
      fields.guestDateOfBirth.min = "1900-01-01";
    }
  }

  function wireEvents() {
    [
      fields.checkInDate,
      fields.checkOutDate,
      fields.adults,
      fields.children,
      fields.infants,
      fields.vehicleType,
      fields.wcShowerRequested,
      fields.nonRefundableSelected,
    ].filter(Boolean).forEach((field) => {
      field.addEventListener("change", handleQuoteRefresh);
      field.addEventListener("input", handleQuoteRefresh);
    });

    fields.checkInDate.addEventListener("change", () => {
      if (fields.checkInDate.value) {
        const nextDay = new Date(fields.checkInDate.value);
        nextDay.setDate(nextDay.getDate() + 1);
        const minCheckOut = toDateInputValue(nextDay);
        fields.checkOutDate.min = minCheckOut;

        if (fields.checkOutDate.value && fields.checkOutDate.value <= fields.checkInDate.value) {
          fields.checkOutDate.value = "";
        }
      } else {
        fields.checkOutDate.value = "";
        fields.checkOutDate.min = getDefaultCheckOutMin();
      }

      renderCalendars();
    });

    fields.checkOutDate.addEventListener("change", renderCalendars);

    if (calendarPrevButton && calendarNextButton) {
      calendarPrevButton.addEventListener("click", () => {
        currentMonthCursor = addMonths(currentMonthCursor, -1);
        renderCalendars();
        loadCalendarAvailability();
      });

      calendarNextButton.addEventListener("click", () => {
        currentMonthCursor = addMonths(currentMonthCursor, 1);
        renderCalendars();
        loadCalendarAvailability();
      });
    }

    form.addEventListener("submit", handleSubmit);
    fields.guestFirstName.addEventListener("input", () => trackStep("booking_details_started"), {
      once: true,
    });

    if (fields.guestNationality) {
      fields.guestNationality.addEventListener("change", handleNationalityChange);
    }

    if (fields.adults) {
      fields.adults.addEventListener("change", handleGuestCountChange);
      fields.adults.addEventListener("input", handleGuestCountChange);
    }

    if (fields.children) {
      fields.children.addEventListener("change", handleGuestCountChange);
      fields.children.addEventListener("input", handleGuestCountChange);
    }

    if (fields.infants) {
      fields.infants.addEventListener("change", handleGuestCountChange);
      fields.infants.addEventListener("input", handleGuestCountChange);
    }

    if (webMcpController) {
      window.addEventListener(
        "pagehide",
        () => {
          webMcpController.abort();
        },
        { once: true },
      );
    }
  }

  async function loadCalendarAvailability() {
    if (!calendarGrid) {
      return;
    }

    if (calendarController) {
      calendarController.abort();
    }

    calendarController = new AbortController();
    const windowStart = formatDateKey(startOfMonth(currentMonthCursor));
    const windowEnd = formatDateKey(endOfMonth(addMonths(currentMonthCursor, 1)));
    calendarDataState = "loading";
    syncCalendarVisualState();
    renderCalendars();

    try {
      const availability = await fetchJson(
        `${apiBase}/availability?from=${encodeURIComponent(windowStart)}&to=${encodeURIComponent(windowEnd)}&unitCode=${encodeURIComponent(unitCode)}`,
        {
          signal: calendarController.signal,
        },
      );

      blockedDates = expandBlockedDates(availability.blockedRanges || []);
      nightlyRateByDate = new Map(
        (availability.nightlyRates || []).map((night) => [night.date, Number(night.rate)]),
      );
      minimumStayNights = Number(availability.unit?.minStayNights || 1);
      calendarDataState = "ready";
      syncCalendarVisualState();
      renderCalendarSync(availability.lastCalendarSyncAt);
      renderCalendars();
      if (!hasCoreFields()) {
        setAvailabilityGuidance();
      }
    } catch (error) {
      if (error.name === "AbortError") {
        return;
      }

      blockedDates = new Set();
      nightlyRateByDate = new Map();
      calendarDataState = "error";
      syncCalendarVisualState();
      renderCalendarSync(null);
      renderCalendars();
      if (!hasCoreFields()) {
        setAvailabilityGuidance();
      }
    }
  }

  async function handleQuoteRefresh() {
    successCard.classList.add("hidden");
    successPaymentWrap.classList.add("hidden");
    submitStatus.textContent = "";

    if (!hasStayDates()) {
      latestQuote = null;
      setAvailabilityGuidance();
      resetSummary();
      return;
    }

    if (availabilityController) {
      availabilityController.abort();
    }
    if (quoteController) {
      quoteController.abort();
    }

    availabilityController = new AbortController();
    quoteController = new AbortController();

    setAvailabilityStatus(texts.checking, "loading");
    submitButton.disabled = true;

    const payload = buildPayload(false);

    try {
      const availability = await fetchJson(
        `${apiBase}/availability?from=${encodeURIComponent(payload.checkInDate)}&to=${encodeURIComponent(payload.checkOutDate)}&unitCode=${encodeURIComponent(unitCode)}`,
        {
          signal: availabilityController.signal,
        },
      );

      if (!availability.available) {
        latestQuote = null;
        setAvailabilityStatus(texts.unavailable, "error");
        resetSummary();
        trackStep("booking_dates_unavailable");
        return;
      }

      setAvailabilityStatus(texts.available, "success");
      trackStep("booking_dates_available");

      if (!canBuildQuote()) {
        latestQuote = null;
        resetSummary();
        return;
      }

      const quoteResult = await fetchJson(`${apiBase}/quote`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: quoteController.signal,
      });

      latestQuote = quoteResult.quote;
      renderQuote(latestQuote, payload);
      trackStep("booking_quote_shown", quoteEventParams(latestQuote));
      submitButton.disabled = false;
    } catch (error) {
      if (error.name === "AbortError") {
        return;
      }

      latestQuote = null;
      setAvailabilityStatus(resolveQuoteErrorMessage(error), "error");
      resetSummary();
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    submitStatus.textContent = "";
    successCard.classList.add("hidden");

    if (!fields.acceptedTerms.checked) {
      submitStatus.textContent = texts.terms;
      submitStatus.className = "booking-submit-status booking-submit-status-error";
      return;
    }

    if (!latestQuote) {
      await handleQuoteRefresh();
    }

    if (!latestQuote) {
      submitStatus.textContent = texts.reservationError;
      submitStatus.className = "booking-submit-status booking-submit-status-error";
      return;
    }

    submitButton.disabled = true;
    trackStep("booking_submitted", quoteEventParams(latestQuote));
    submitStatus.textContent = texts.created;
    submitStatus.className = "booking-submit-status booking-submit-status-loading";

    try {
      const reservationResult = await fetchJson(`${apiBase}/reservations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(buildPayload(true)),
      });

      showSuccess(reservationResult);

      if (reservationResult.payment?.hostedCheckoutUrl) {
        submitStatus.textContent = texts.redirecting;
        submitStatus.className = "booking-submit-status booking-submit-status-loading";
        trackStep("begin_checkout", quoteEventParams(latestQuote));
        window.location.assign(reservationResult.payment.hostedCheckoutUrl);
        return;
      }

      submitStatus.textContent = texts.config;
      submitStatus.className = "booking-submit-status booking-submit-status-warning";
    } catch (error) {
      const isConflict = error?.payload?.error === "conflict" || error?.payload?.status === 409;

      if (isConflict) {
        // The selected nights were just taken (another guest/OTA or the
        // 30-minute pending-payment hold of a previous attempt). Show the
        // clear unavailable message instead of the generic failure and
        // refresh the calendar so the newly blocked nights are visible.
        latestQuote = null;
        submitStatus.textContent = texts.unavailable;
        submitStatus.className = "booking-submit-status booking-submit-status-error";
        setAvailabilityStatus(texts.unavailable, "error");
        resetSummary();
        loadCalendarAvailability();
      } else {
        submitStatus.textContent = texts.reservationError;
        submitStatus.className = "booking-submit-status booking-submit-status-error";
      }
    } finally {
      submitButton.disabled = false;
    }
  }

  function buildPayload(includeGuestDetails) {
    const payload = {
      unitCode,
      locale,
      checkInDate: fields.checkInDate.value,
      checkOutDate: fields.checkOutDate.value,
      adults: Number(fields.adults.value || 0),
      children: Number(fields.children.value || 0),
      infants: Number(fields.infants?.value || 0),
      vehicleType: fields.vehicleType?.value || "",
      wcShowerRequested: Boolean(fields.wcShowerRequested?.checked),
      nonRefundableSelected: fields.nonRefundableSelected.checked,
    };

    if (includeGuestDetails) {
      payload.guestFirstName = fields.guestFirstName.value.trim();
      payload.guestLastName = fields.guestLastName.value.trim();
      payload.guestEmail = fields.guestEmail.value.trim();
      payload.guestMobilePhone = fields.guestMobilePhone.value.trim();
      payload.guestDateOfBirth = fields.guestDateOfBirth.value.trim();
      payload.guestAddressStreet = fields.guestAddressStreet.value.trim();
      payload.guestAddressZip = fields.guestAddressZip.value.trim();
      payload.guestAddressCity = fields.guestAddressCity.value.trim();
      payload.guestAddressCountry = fields.guestAddressCountry.value.trim();
      payload.guestNationality = fields.guestNationality.value;
      payload.guestIdDocumentNumber = fields.guestIdDocumentNumber.value.trim();
      payload.additionalGuests = collectAdditionalGuests();
      payload.remarks = fields.remarks.value.trim();
      payload.acceptedTerms = fields.acceptedTerms.checked;
    }

    return payload;
  }

  function renderCalendars() {
    if (!calendarGrid) {
      return;
    }

    clearRangePreview();
    dayButtonsByKey.clear();
    calendarGrid.innerHTML = "";

    for (let monthOffset = 0; monthOffset < 2; monthOffset += 1) {
      const monthDate = addMonths(currentMonthCursor, monthOffset);
      calendarGrid.appendChild(buildMonthElement(monthDate));
    }
  }

  function buildMonthElement(monthDate) {
    const month = document.createElement("section");
    month.className = "booking-month";

    const title = document.createElement("h4");
    title.className = "booking-month-title";
    title.textContent = new Intl.DateTimeFormat(locale, {
      month: "long",
      year: "numeric",
    }).format(monthDate);
    month.appendChild(title);

    const weekdays = document.createElement("div");
    weekdays.className = "booking-weekdays";
    getWeekdayLabels().forEach((label) => {
      const cell = document.createElement("span");
      cell.textContent = label;
      weekdays.appendChild(cell);
    });
    month.appendChild(weekdays);

    const days = document.createElement("div");
    days.className = "booking-days";

    const firstDay = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
    const leadingOffset = (firstDay.getDay() + 6) % 7;
    for (let index = 0; index < leadingOffset; index += 1) {
      const spacer = document.createElement("div");
      spacer.className = "booking-day-spacer";
      days.appendChild(spacer);
    }

    const daysInMonth = new Date(monthDate.getFullYear(), monthDate.getMonth() + 1, 0).getDate();
    for (let day = 1; day <= daysInMonth; day += 1) {
      const cellDate = new Date(monthDate.getFullYear(), monthDate.getMonth(), day);
      days.appendChild(buildDayButton(cellDate));
    }

    month.appendChild(days);
    return month;
  }

  function buildDayButton(date) {
    const button = document.createElement("button");
    const dateKey = formatDateKey(date);
    const isCalendarUnavailable = calendarDataState !== "ready";
    const isPast = dateKey < fields.checkInDate.min;
    const isBlocked = blockedDates.has(dateKey);
    const isMinStayBlocked = !isPast && !isBlocked && !canStartStayOn(dateKey);
    // A night can be occupied (blocked) and still be a valid check-out day:
    // the next guest arrives that evening, so departure stays possible.
    const canArrive = !isCalendarUnavailable && !isPast && !isBlocked && !isMinStayBlocked;
    const canDepart = !isCalendarUnavailable && !isPast && isValidCheckoutFor(fields.checkInDate.value, dateKey);
    const isSelectable = canArrive || canDepart;
    const isSelectedStart = dateKey === fields.checkInDate.value;
    const isSelectedEnd = dateKey === fields.checkOutDate.value;
    const inSelectedRange = isDateInsideSelectedRange(dateKey);

    button.type = "button";
    button.className = "booking-day";
    button.dataset.dateKey = dateKey;
    dayButtonsByKey.set(dateKey, button);

    if (!isSelectable) {
      button.classList.add("booking-day-disabled");
      button.disabled = true;
    }

    if (isPast) {
      button.classList.add("booking-day-past");
    } else if (isCalendarUnavailable) {
      button.classList.add("booking-day-unavailable-data");
    } else if (isSelectedStart || isSelectedEnd) {
      button.classList.add("booking-day-selected");
    } else if (inSelectedRange) {
      button.classList.add("booking-day-in-range");
    } else if (isBlocked) {
      button.classList.add(isSelectable ? "booking-day-checkout-capable" : "booking-day-blocked");
    } else if (isMinStayBlocked) {
      button.classList.add(canDepart ? "booking-day-checkout-capable" : "booking-day-blocked");
    }

    const ariaDate = new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(date);
    button.setAttribute(
      "aria-label",
      isBlocked && canDepart ? `${ariaDate}, ${texts.calendarDeparture}` : ariaDate,
    );

    if (isSelectable) {
      button.addEventListener("click", () => handleCalendarSelection(dateKey));
      button.addEventListener("mouseenter", () => applyRangePreview(dateKey));
      button.addEventListener("mouseleave", () => applyRangePreview(null));
      button.addEventListener("focus", () => applyRangePreview(dateKey));
      button.addEventListener("blur", () => applyRangePreview(null));
    }

    const dayNumber = document.createElement("span");
    dayNumber.className = "booking-day-number";
    dayNumber.textContent = String(date.getDate());
    button.appendChild(dayNumber);

    const state = document.createElement("span");
    state.className = "booking-day-state";
    if (isSelectedStart) {
      state.textContent = texts.calendarArrival;
    } else if (isSelectedEnd) {
      state.textContent = texts.calendarDeparture;
    } else if (isCalendarUnavailable) {
      state.textContent = "";
    } else if ((isBlocked || isMinStayBlocked) && canDepart) {
      state.textContent = texts.calendarDeparture;
    } else if (isPast || isBlocked || isMinStayBlocked) {
      state.textContent = "";
    } else if (nightlyRateByDate.has(dateKey)) {
      state.textContent = formatDayPrice(nightlyRateByDate.get(dateKey));
    } else {
      state.textContent = "";
    }
    button.appendChild(state);

    return button;
  }

  function handleCalendarSelection(dateKey) {
    const hasStart = Boolean(fields.checkInDate.value);
    const hasEnd = Boolean(fields.checkOutDate.value);

    if (!hasStart) {
      fields.checkInDate.value = dateKey;
      fields.checkOutDate.value = "";
    } else if (!hasEnd) {
      if (dateKey === fields.checkInDate.value) {
        fields.checkInDate.value = "";
        fields.checkOutDate.value = "";
      } else if (isValidCheckoutFor(fields.checkInDate.value, dateKey)) {
        fields.checkOutDate.value = dateKey;
      } else if (isSelectableArrival(dateKey)) {
        // Start a fresh range from the clicked day (covers clicking a free
        // day before the current arrival, or after a blocked gap).
        fields.checkInDate.value = dateKey;
        fields.checkOutDate.value = "";
      }
    } else if (isSelectableArrival(dateKey)) {
      // Start a fresh range from the clicked day.
      fields.checkInDate.value = dateKey;
      fields.checkOutDate.value = "";
    } else if (isValidCheckoutFor(fields.checkInDate.value, dateKey)) {
      // The clicked day cannot start a new stay (e.g. a booked night) but
      // is a valid check-out from the current arrival: adjust departure only.
      fields.checkOutDate.value = dateKey;
    }

    fields.checkOutDate.min = fields.checkInDate.value
      ? getMinimumCheckoutFor(fields.checkInDate.value)
      : getDefaultCheckOutMin();
    renderCalendars();
    setAvailabilityGuidance();
    handleQuoteRefresh();
  }

  // A date is a valid check-out when every night between check-in and that
  // day is free. The check-out day itself may be blocked: the next guest
  // arrives that evening, so leaving that morning is perfectly fine.
  function isValidCheckoutFor(checkInKey, checkoutKey) {
    if (!checkInKey || !checkoutKey || checkoutKey <= checkInKey) {
      return false;
    }
    if (checkoutKey < getMinimumCheckoutFor(checkInKey)) {
      return false;
    }
    if (blockedDates.has(checkInKey)) {
      return false;
    }
    return !rangeContainsBlockedDate(checkInKey, checkoutKey);
  }

  function isSelectableArrival(dateKey) {
    return (
      dateKey >= fields.checkInDate.min &&
      !blockedDates.has(dateKey) &&
      canStartStayOn(dateKey)
    );
  }

  function getMinimumCheckoutFor(checkInKey) {
    return formatDateKey(addDaysTo(checkInKey, minimumStayNights));
  }

  function addDaysTo(dateKey, days) {
    const cursor = new Date(`${dateKey}T00:00:00`);
    cursor.setDate(cursor.getDate() + days);
    return cursor;
  }

  // Live range preview while hovering/focusing a potential check-out day.
  function applyRangePreview(dateKey) {
    clearRangePreview();

    const checkInKey = fields.checkInDate.value;
    const checkOutKey = fields.checkOutDate.value;
    if (!checkInKey || checkOutKey || !dateKey || dateKey <= checkInKey) {
      return;
    }
    if (!isValidCheckoutFor(checkInKey, dateKey)) {
      return;
    }

    dayButtonsByKey.forEach((dayEl, key) => {
      if (key > checkInKey && key < dateKey) {
        dayEl.classList.add("booking-day-preview-in-range");
      }
    });

    const checkoutEl = dayButtonsByKey.get(dateKey);
    if (checkoutEl) {
      checkoutEl.classList.add("booking-day-preview-checkout");
      const state = checkoutEl.querySelector(".booking-day-state");
      if (state) {
        checkoutEl.dataset.restingStateText = state.textContent;
        state.textContent = texts.calendarDeparture;
      }
    }
  }

  function clearRangePreview() {
    dayButtonsByKey.forEach((dayEl) => {
      dayEl.classList.remove("booking-day-preview-in-range", "booking-day-preview-checkout");
      if (dayEl.dataset.restingStateText !== undefined) {
        const state = dayEl.querySelector(".booking-day-state");
        if (state) {
          state.textContent = dayEl.dataset.restingStateText;
        }
        delete dayEl.dataset.restingStateText;
      }
    });
  }

  function isDateInsideSelectedRange(dateKey) {
    return Boolean(
      fields.checkInDate.value &&
      fields.checkOutDate.value &&
      dateKey > fields.checkInDate.value &&
      dateKey < fields.checkOutDate.value
    );
  }

  function rangeContainsBlockedDate(startKey, endKey) {
    const cursor = new Date(`${startKey}T00:00:00`);
    cursor.setDate(cursor.getDate() + 1);

    while (formatDateKey(cursor) < endKey) {
      if (blockedDates.has(formatDateKey(cursor))) {
        return true;
      }
      cursor.setDate(cursor.getDate() + 1);
    }

    return false;
  }

  function canStartStayOn(startKey) {
    const cursor = new Date(`${startKey}T00:00:00`);

    for (let nightIndex = 0; nightIndex < minimumStayNights; nightIndex += 1) {
      const key = formatDateKey(cursor);
      if (blockedDates.has(key)) {
        return false;
      }
      cursor.setDate(cursor.getDate() + 1);
    }

    return true;
  }

  function hasSelectableDepartureAfter(startKey) {
    if (!canStartStayOn(startKey)) {
      return false;
    }
    // The earliest possible check-out must only have free nights before it;
    // the check-out day itself may be blocked by the next guest's arrival.
    return !rangeContainsBlockedDate(startKey, getMinimumCheckoutFor(startKey));
  }

  function expandBlockedDates(ranges) {
    const set = new Set();

    ranges.forEach((range) => {
      const cursor = new Date(`${range.startDate}T00:00:00`);
      const end = new Date(`${range.endDate}T00:00:00`);

      while (cursor < end) {
        set.add(formatDateKey(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
    });

    return set;
  }

  function hasCoreFields() {
    return canBuildQuote();
  }

  function supportsWebMcp() {
    return Boolean(
      typeof navigator !== "undefined" &&
      navigator.modelContext &&
      typeof navigator.modelContext.registerTool === "function"
    );
  }

  function registerWebMcpTools() {
    if (!webMcpController) {
      return;
    }

    navigator.modelContext.registerTool(
      {
        name: availabilityToolName,
        description: availabilityToolDescription,
        inputSchema: {
          type: "object",
          properties: {
            checkInDate: {
              type: "string",
              description: "Arrival date in YYYY-MM-DD format.",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
            },
            checkOutDate: {
              type: "string",
              description: "Departure date in YYYY-MM-DD format.",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
            },
          },
          required: ["checkInDate", "checkOutDate"],
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async ({ checkInDate, checkOutDate }) => {
          applyToolStayInputs(checkInDate, checkOutDate);
          const availability = await fetchAvailabilityForRange(checkInDate, checkOutDate);

          if (!availability.available) {
            latestQuote = null;
            setAvailabilityStatus(texts.unavailable, "error");
            resetSummary();
          } else {
            setAvailabilityStatus(texts.available, "success");
          }

          renderCalendarSync(availability.lastCalendarSyncAt || null);

          return {
            unitCode,
            available: availability.available,
            minStayNights: availability.unit?.minStayNights || minimumStayNights,
            blockedRanges: availability.blockedRanges || [],
            nightlyRates: availability.nightlyRates || [],
            lastCalendarSyncAt: availability.lastCalendarSyncAt || null,
          };
        },
      },
      { signal: webMcpController.signal },
    );

    navigator.modelContext.registerTool(
      {
        name: quoteToolName,
        description: quoteToolDescription,
        inputSchema: {
          type: "object",
          properties: {
            checkInDate: {
              type: "string",
              description: "Arrival date in YYYY-MM-DD format.",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
            },
            checkOutDate: {
              type: "string",
              description: "Departure date in YYYY-MM-DD format.",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
            },
            adults: {
              type: "number",
              description: "Number of adult travellers.",
            },
            children: {
              type: "number",
              description: "Number of children under 16.",
            },
            infants: {
              type: "number",
              description: "Number of infants aged 0 to 2.",
            },
            vehicleType: {
              type: "string",
              description: "Vehicle category for the stay.",
              enum: [
                "standard_car",
                "car_roof_tent",
                "van",
                "caravan",
                "motorhome_upto_6_5m",
                "motorhome_over_6_5m",
              ],
            },
            wcShowerRequested: {
              type: "boolean",
              description: "Set to true to include indoor WC-shower access.",
            },
            nonRefundableSelected: {
              type: "boolean",
              description:
                "Set to true only if the traveller explicitly chooses the discounted non-refundable rate when eligible.",
            },
          },
          required: ["checkInDate", "checkOutDate", "adults"],
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async (input) => {
          applyToolQuoteInputs(input);
          return fetchQuoteForCurrentForm();
        },
      },
      { signal: webMcpController.signal },
    );
  }

  function applyToolStayInputs(checkInDate, checkOutDate) {
    fields.checkInDate.value = checkInDate || "";
    fields.checkOutDate.value = checkOutDate || "";

    if (fields.checkInDate.value) {
      fields.checkOutDate.min = getMinimumCheckoutFor(fields.checkInDate.value);
      currentMonthCursor = startOfMonth(new Date(`${fields.checkInDate.value}T00:00:00`));
    } else {
      fields.checkOutDate.min = getDefaultCheckOutMin();
    }

    renderCalendars();
    loadCalendarAvailability();
  }

  function applyToolQuoteInputs(input) {
    applyToolStayInputs(input.checkInDate, input.checkOutDate);
    fields.adults.value = String(input.adults ?? 1);
    fields.children.value = String(input.children ?? 0);
    if (fields.infants) {
      fields.infants.value = String(input.infants ?? 0);
    }
    if (fields.vehicleType) {
      fields.vehicleType.value = input.vehicleType || "";
    }
    if (fields.wcShowerRequested) {
      fields.wcShowerRequested.checked = Boolean(input.wcShowerRequested);
    }
    fields.nonRefundableSelected.checked = Boolean(input.nonRefundableSelected);
  }

  async function fetchAvailabilityForRange(checkInDate, checkOutDate) {
    return fetchJson(
      `${apiBase}/availability?from=${encodeURIComponent(checkInDate)}&to=${encodeURIComponent(checkOutDate)}&unitCode=${encodeURIComponent(unitCode)}`,
    );
  }

  async function fetchQuoteForCurrentForm() {
    const payload = buildPayload(false);
    const availability = await fetchAvailabilityForRange(payload.checkInDate, payload.checkOutDate);

    if (!availability.available) {
      latestQuote = null;
      setAvailabilityStatus(texts.unavailable, "error");
      resetSummary();

      return {
        unitCode,
        available: false,
        blockedRanges: availability.blockedRanges || [],
        lastCalendarSyncAt: availability.lastCalendarSyncAt || null,
      };
    }

    setAvailabilityStatus(texts.available, "success");
    renderCalendarSync(availability.lastCalendarSyncAt || null);

    const quoteResult = await fetchJson(`${apiBase}/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    latestQuote = quoteResult.quote;
    renderQuote(latestQuote, payload);
    submitButton.disabled = false;

    return {
      unitCode,
      available: true,
      quote: quoteResult.quote,
      bookingInput: quoteResult.bookingInput,
      lastCalendarSyncAt: availability.lastCalendarSyncAt || null,
    };
  }

  function hasStayDates() {
    return Boolean(fields.checkInDate.value && fields.checkOutDate.value);
  }

  function canBuildQuote() {
    return (
      hasStayDates() &&
      Number(fields.adults.value || 0) >= 1
    );
  }

  function renderQuote(quote, payload) {
    const nightLabel = quote.nights > 1 ? texts.nightPlural : texts.nightSingular;
    summary.stayLabel.textContent = `${formatDate(payload.checkInDate)} → ${formatDate(payload.checkOutDate)} · ${quote.nights}\u00a0${nightLabel}`;
    summary.baseAmount.textContent = formatCurrency(quote.baseAmount, quote.currency);
    summary.taxAmount.textContent = formatCurrency(quote.touristTaxAmount, quote.currency);
    if (summary.guestSurcharge) {
      summary.guestSurcharge.textContent = formatCurrency(quote.guestSurchargeAmount || 0, quote.currency);
    }
    if (summary.optionsAmount) {
      if (unitCode === "eco-studio" && quote.optionsAmount === 0) {
        summary.optionsAmount.textContent = texts.complimentaryLabel || "Complimentary";
        summary.optionsAmount.classList.add("booking-discount-highlight");
      } else {
        summary.optionsAmount.textContent = formatCurrency(quote.optionsAmount, quote.currency);
        summary.optionsAmount.classList.remove("booking-discount-highlight");
      }

      if (unitCode === "parking-space") {
        const row = summary.optionsAmount.closest("div");
        if (row) {
          row.style.display = quote.appliedOptions.wcShowerRequested ? "flex" : "none";
        }
      }
    }

    if (summary.longStayDiscount) {
      summary.longStayDiscount.textContent = formatSignedCurrency(-quote.longStayDiscountAmount, quote.currency);
      const row = summary.longStayDiscount.closest(".booking-discount-row");
      if (row) {
        row.style.display = quote.longStayDiscountAmount > 0 ? "flex" : "none";
      }
    }

    if (summary.nonRefundableDiscount) {
      summary.nonRefundableDiscount.textContent = formatSignedCurrency(-quote.nonRefundableDiscountAmount, quote.currency);
      const row = summary.nonRefundableDiscount.closest(".booking-discount-row");
      if (row) {
        row.style.display = quote.nonRefundableDiscountAmount > 0 ? "flex" : "none";
      }
    }

    summary.paymentFee.textContent = formatCurrency(quote.paymentFeeAmount, quote.currency);
    summary.totalAmount.textContent = formatCurrency(quote.totalAmount, quote.currency);
    renderLiveTotal(summary.totalAmount.textContent, summary.stayLabel.textContent);

    nonRefundableCheckbox.disabled = !quote.canSelectNonRefundableDiscount;
    if (!quote.canSelectNonRefundableDiscount) {
      nonRefundableCheckbox.checked = false;
    }
  }

  // Below 980px the summary card sits under the pay button: repeat the total
  // next to the dates and in a bar at the bottom of the screen.
  function renderLiveTotal(amount, stay) {
    liveTotal.amounts.forEach((element) => {
      element.textContent = amount;
    });
    liveTotal.stays.forEach((element) => {
      element.textContent = stay;
    });
    liveTotal.containers.forEach((element) => {
      element.hidden = !amount;
    });
    document.body.classList.toggle("booking-has-total", Boolean(amount));
  }

  function quoteEventParams(quote) {
    return {
      value: quote.totalAmount,
      currency: quote.currency || "CHF",
      nights: quote.nights,
    };
  }

  // One event per step and page view, so the GA4 funnel counts visitors rather
  // than date changes. candcTrack (base.njk) drops everything without consent.
  // Never add guest details to the parameters.
  function trackStep(eventName, params = {}) {
    if (trackedSteps.has(eventName) || typeof window.candcTrack !== "function") {
      return;
    }

    const sent = window.candcTrack(eventName, { unit_code: unitCode, site_locale: locale, ...params });
    if (sent) {
      trackedSteps.add(eventName);
    }
  }

  function resetSummary() {
    summary.stayLabel.textContent = texts.summaryEmptyStay;
    summary.baseAmount.textContent = texts.summaryPendingAmount;
    summary.taxAmount.textContent = texts.summaryPendingAmount;
    if (summary.guestSurcharge) {
      summary.guestSurcharge.textContent = texts.summaryPendingAmount;
    }
    if (summary.optionsAmount) {
      summary.optionsAmount.textContent = texts.summaryPendingAmount;
      if (unitCode === "parking-space") {
        const row = summary.optionsAmount.closest("div");
        if (row) {
          row.style.display = "none";
        }
      }
    }

    if (summary.longStayDiscount) {
      summary.longStayDiscount.textContent = texts.summaryPendingAmount;
      const row = summary.longStayDiscount.closest(".booking-discount-row");
      if (row) {
        row.style.display = "none";
      }
    }

    if (summary.nonRefundableDiscount) {
      summary.nonRefundableDiscount.textContent = texts.summaryPendingAmount;
      const row = summary.nonRefundableDiscount.closest(".booking-discount-row");
      if (row) {
        row.style.display = "none";
      }
    }

    summary.paymentFee.textContent = texts.summaryPendingAmount;
    summary.totalAmount.textContent = texts.summaryPendingAmount;
    renderLiveTotal("", "");
    submitButton.disabled = true;
  }

  function handleNationalityChange() {
    const nationality = (fields.guestNationality.value || "").trim().toLowerCase();
    const docGroup = document.getElementById("booking-id-document-group");
    if (!docGroup) {
      return;
    }

    const isSwiss = nationality === "ch";

    if (isSwiss || nationality === "") {
      docGroup.classList.add("hidden");
      if (fields.guestIdDocumentNumber) {
        fields.guestIdDocumentNumber.required = false;
      }
    } else {
      docGroup.classList.remove("hidden");
      if (fields.guestIdDocumentNumber) {
        fields.guestIdDocumentNumber.required = true;
      }
    }
  }

  function handleGuestCountChange() {
    syncAdditionalGuests();
  }

  function collectAdditionalGuests() {
    const guests = [];
    const containers = document.querySelectorAll("#booking-additional-guests-container .booking-additional-guest");

    containers.forEach((container) => {
      const firstNameInput = container.querySelector('input[name="additionalGuestFirstName"]');
      const lastNameInput = container.querySelector('input[name="additionalGuestLastName"]');
      if (firstNameInput && lastNameInput) {
        const firstName = firstNameInput.value.trim();
        const lastName = lastNameInput.value.trim();
        if (firstName || lastName) {
          guests.push({ firstName, lastName });
        }
      }
    });

    return guests;
  }

  function syncAdditionalGuests() {
    const section = document.getElementById("booking-additional-guests-section");
    const container = document.getElementById("booking-additional-guests-container");
    const template = document.getElementById("booking-additional-guest-template");

    if (!section || !container || !template) {
      return;
    }

    const adultCount = Number(fields.adults.value || 1);
    const childCount = Number(fields.children.value || 0);
    const infantCount = Number(fields.infants?.value || 0);
    const additionalCount = Math.max(0, adultCount + childCount + infantCount - 1);

    if (additionalCount <= 0) {
      section.classList.add("hidden");
      container.innerHTML = "";
      return;
    }

    section.classList.remove("hidden");
    const existing = container.children.length;

    if (existing < additionalCount) {
      for (let index = existing; index < additionalCount; index += 1) {
        const clone = template.content.cloneNode(true);
        container.appendChild(clone);
      }
    } else if (existing > additionalCount) {
      while (container.children.length > additionalCount) {
        container.removeChild(container.lastChild);
      }
    }

    updateGuestNumbers();
  }

  function updateGuestNumbers() {
    const container = document.getElementById("booking-additional-guests-container");
    if (!container) {
      return;
    }

    const guests = container.querySelectorAll(".booking-additional-guest");
    guests.forEach((guest, index) => {
      const numberEl = guest.querySelector(".booking-guest-number");
      if (numberEl) {
        numberEl.textContent = `${texts.guestLabel} ${index + 2}`;
      }
    });
  }

  function setAvailabilityGuidance() {
    if (calendarDataState === "error") {
      setAvailabilityStatus(texts.quoteError, "error");
      return;
    }

    if (fields.checkInDate.value && !fields.checkOutDate.value) {
      if (
        !canStartStayOn(fields.checkInDate.value) ||
        !hasSelectableDepartureAfter(fields.checkInDate.value)
      ) {
        setAvailabilityStatus(
          texts.minimumStayArrivalTemplate.replace("{nights}", String(minimumStayNights)),
          "error",
        );
        return;
      }

      setAvailabilityStatus(calendarHelpText || texts.enterDates, "neutral");
      return;
    }

    setAvailabilityStatus(texts.enterDates, "neutral");
  }

  function setAvailabilityStatus(message, tone) {
    availabilityStatus.textContent = message;
    availabilityStatus.className = `booking-status booking-status-${tone}`;
  }

  function showSuccess(reservationResult) {
    successCard.classList.remove("hidden");
    successReference.textContent = reservationResult.reservation.publicReference;
    successManageLink.href = reservationResult.reservation.manageUrl;

    if (reservationResult.payment?.hostedCheckoutUrl) {
      successPaymentWrap.classList.remove("hidden");
      successPaymentLink.href = reservationResult.payment.hostedCheckoutUrl;
    } else {
      successPaymentWrap.classList.add("hidden");
    }
  }

  async function fetchJson(url, init) {
    const response = await fetch(url, init);
    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const message = data?.message || `Request failed with status ${response.status}`;
      const error = new Error(message);
      error.payload = data;
      throw error;
    }

    return data;
  }

  function resolveQuoteErrorMessage(error) {
    const details = error?.payload?.details;

    if (Array.isArray(details)) {
      const minStayDetail = details.find(
        (detail) =>
          detail?.field === "checkOutDate" &&
          typeof detail?.message === "string" &&
          detail.message.startsWith("Minimum stay is "),
      );

      if (minStayDetail) {
        const match = minStayDetail.message.match(/Minimum stay is (\d+)/);
        if (match) {
          return texts.minimumStayTemplate.replace("{nights}", match[1]);
        }
      }

      const firstMessage = details.find((detail) => typeof detail?.message === "string")?.message;
      if (firstMessage) {
        return firstMessage;
      }
    }

    return error?.message || texts.quoteError;
  }

  function formatCurrency(value, currency) {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "CHF",
      minimumFractionDigits: 2,
    }).format(value || 0);
  }

  function formatDayPrice(value) {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "CHF",
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(value || 0);
  }

  function formatSignedCurrency(value, currency) {
    if (!value) {
      return formatCurrency(0, currency);
    }

    return `${value < 0 ? "-" : "+"}${formatCurrency(Math.abs(value), currency)}`;
  }

  function toDateInputValue(date) {
    return date.toISOString().slice(0, 10);
  }

  function getDefaultCheckOutMin() {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return toDateInputValue(tomorrow);
  }

  function formatDateKey(date) {
    if (typeof date === "string") {
      return date;
    }

    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function startOfMonth(date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  function endOfMonth(date) {
    return new Date(date.getFullYear(), date.getMonth() + 1, 0);
  }

  function addMonths(date, amount) {
    return new Date(date.getFullYear(), date.getMonth() + amount, 1);
  }

  function getWeekdayLabels() {
    const labels = [];
    const baseMonday = new Date(Date.UTC(2026, 0, 5));

    for (let index = 0; index < 7; index += 1) {
      const date = new Date(baseMonday);
      date.setUTCDate(baseMonday.getUTCDate() + index);
      labels.push(
        new Intl.DateTimeFormat(locale, { weekday: "short" })
          .format(date)
          .replace(".", ""),
      );
    }

    return labels;
  }

  function renderCalendarSync(isoDateTime) {
    if (!calendarSync) {
      return;
    }

    if (!isoDateTime) {
      calendarSync.textContent = "";
      return;
    }

    const formatted = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(isoDateTime));

    calendarSync.textContent = `${texts.calendarLastSyncPrefix}: ${formatted}`;
  }

  function syncCalendarVisualState() {
    if (!calendarShell) {
      return;
    }

    calendarShell.dataset.state = calendarDataState;
  }

  function formatDate(isoDate) {
    if (!isoDate) {
      return "";
    }

    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(new Date(`${isoDate}T00:00:00`));
  }
})();
