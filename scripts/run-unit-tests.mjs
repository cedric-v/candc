#!/usr/bin/env node
// Lance les tests unitaires (réservation, prix, API + e-mails) dans un seul
// processus, pour que c8 mesure la couverture de functions/ en une passe.
await import("./booking-logic-tests.mjs");
await import("./booking-rules-tests.mjs");
await import("./booking-handler-tests.mjs");
await import("./email-tests.mjs");
