#!/usr/bin/env node
// Lance les tests unitaires (logique de réservation + e-mails) dans un seul
// processus, pour que c8 mesure la couverture de functions/ en une passe.
await import("./booking-logic-tests.mjs");
await import("./email-tests.mjs");
