# Booking Tech Setup

## Vue d'ensemble

Cette base technique ajoute :

- `functions/api/booking/*` pour les endpoints Pages Functions
- `functions/_lib/*` pour la logique partagee
- `migrations/0001_booking_schema.sql` pour initialiser D1
- `wrangler.toml.example` comme point de depart de configuration Cloudflare

L'architecture est maintenant concue autour d'un concept d'`unite reservable`.

Un parking et un studio peuvent donc partager :

- le meme moteur de reservation
- la meme base D1
- les memes primitives paiement / agenda / emails

tout en gardant :

- des calendriers separes
- des tarifs separes
- des flux ICS separes
- des regles metier qui peuvent diverger par unite
- des options et contraintes specifiques par unite via `settings_json`

## Endpoints MVP poses

- `GET /api/booking/availability?from=YYYY-MM-DD&to=YYYY-MM-DD`
- `POST /api/booking/quote`
- `POST /api/booking/reservations`
- `GET /api/booking/ics/:feedToken`
- `POST /api/booking/sumup/webhook`
- `GET /api/booking/manage/:token`
- `POST /api/booking/manage/:token`
- `POST /api/internal/sync/booking-ics`
- `POST /api/internal/sync/google-calendar`
- `POST /api/internal/jobs/run`
- `GET /api/admin/booking`
- `POST /api/admin/booking` (actions `create_calendar_block`,
  `delete_calendar_block`, `rotate_manage_token`, `update_wc_confirmation`,
  `run_booking_sync`, `run_arrival_emails`, `validate_calendar_sources`,
  `run_sensitive_data_retention`)

## Localisation des pages de gestion

Les pages client `/booking/manage/{token}` et `/booking/confirmation` sont rendues dans la langue de la reservation (`reservations.locale`, choisie lors de la reservation), avec repli sur l'en-tete `Accept-Language`. Les chaines UI (formulaire, boutons, notifications de statut, page de confirmation) vivent dans `functions/_lib/manage-i18n.js` pour les 7 langues du site (fr, en, de, es, pt, it, nl), au meme titre que les e-mails transactionnels (`functions/_lib/email.js`). Toute modification d'un texte visible sur ces pages doit passer par ce module.

## WebMCP / agent readiness

Le projet expose maintenant une couche agent-ready progressive pour les usages en navigateur :

- `src/llms.txt`
- `src/.well-known/site-context.json`
- WebMCP declaratif sur les formulaires publics critiques
- WebMCP imperatif pour les outils de lecture de disponibilite et de devis

Surfaces actuellement exposees :

- `/{locale}/parking/booking/`
  - `check_parking_availability`
  - `quote_parking_stay`
  - `start_parking_reservation_checkout`
- `/{locale}/eco-studio/booking/`
  - `check_studio_availability`
  - `quote_studio_stay`
  - `start_studio_reservation_checkout`
- `/booking/manage/{token}`
  - `update_existing_reservation`

Choix de conception :

- les outils de lecture (`availability`, `quote`) sont imperatifs et `readOnly`
- les actions sensibles de reservation et de modification restent visibles dans l'interface humaine et sont exposees via les formulaires
- le back-office admin n'est pas expose comme surface WebMCP publique

Limitation importante :

- selon la documentation officielle WebMCP, un contexte navigateur visible est requis ; cette couche ne remplace donc pas les APIs JSON pour les usages headless

Verification recommandee :

1. activer le flag Chrome `chrome://flags/#enable-webmcp-testing`
2. ouvrir le funnel `/{locale}/parking/booking/`
3. verifier les outils avec l'extension `Model Context Tool Inspector`
4. lancer Lighthouse et verifier les audits :
   - `Registered WebMCP tools`
   - `Forms missing declarative WebMCP`

## Variables d'environnement attendues

- `PUBLIC_BASE_URL`
- `DEFAULT_BOOKING_UNIT_CODE`
- `TOURIST_TAX_ADULT_CHF`
- `WC_SHOWER_CLEANING_FEE_CHF` — tarif hebdomadaire de l'option WC-douche (10 CHF couvre les 7 premieres nuites, puis 10 CHF par semaine entamee)
- `PAYMENT_FEE_RATE`
- `PAYMENT_FEE_FIXED_CHF`
- `PENDING_PAYMENT_HOLD_MINUTES` — duree (minutes) pendant laquelle une reservation en attente de paiement tient ses dates ; defaut `30`
- `PENDING_PAYMENT_REMINDER_WINDOW_MINUTES` — fenetre (minutes) avant expiration pendant laquelle le job horaire envoie un e-mail de rappel ; bornee a la duree du hold ; defaut `20`
- `SENSITIVE_DATA_RETENTION_MONTHS` — duree (mois) de conservation des donnees sensibles du voyageur (numero de piece d'identite, nationalite, date de naissance) apres la fin du sejour ; au-dela, anonymisees (`NULL`) par le job quotidien `retention` ; defaut `12`
- `TIMEZONE`
- `DEFAULT_CHECK_IN_TIME`
- `DEFAULT_CHECK_IN_END_TIME`
- `DEFAULT_CHECK_OUT_TIME`
- `ENABLE_GOOGLE_CALENDAR_SYNC`
- `MIN_STAY_NIGHTS_PARKING_SPACE`
- `MIN_STAY_NIGHTS_ECO_STUDIO`
- `REVIEW_LINK_PARKING` — lien d'avis Google pour le parking ; injecte dans `__REVIEW_LINK__` de l'e-mail de demande d'avis (variable Cloudflare Pages, production + preview : https://g.page/r/CbsI1IDQnZP4EBM/review)
- `REVIEW_LINK_STUDIO` — lien d'avis Google pour le studio ; injecte dans `__REVIEW_LINK__` de l'e-mail de demande d'avis (variable Cloudflare Pages, production + preview : https://g.page/r/Ca5HhJ5WSkT6EBM/review)
- `ADMIN_ACCESS_TOKEN`
- `ADMIN_NOTIFICATION_EMAIL`
- `EMAIL_FROM` — expediteur des e-mails transactionnels (format `Nom <adresse@domaine>`) ; requis pour activer l'envoi
- `EMAIL_REPLY_TO` — adresse de reponse ; si absente, les reponses vont a l'expediteur
- `RESEND_API_KEY`
- `GARAGE_INSTRUCTIONS` — JSON objet cle par code de langue (`fr`, `en`, `de`, `es`, `pt`, `it`, `nl`), injecte dans `__GARAGE_INSTRUCTIONS__` de l'e-mail d'arrivee parking ; `{}` = aucune instruction ; les retours a la ligne d'un texte doivent etre echappes en `\n` pour rester du JSON valide
- `WIFI_STUDIO_PASSWORD` — secret ; injecte dans `__WIFI_STUDIO_PASSWORD__` (Wi-Fi devant le garage, e-mail d'arrivee parking)
- `WIFI_TERRACE_PASSWORD` — secret ; injecte dans `__WIFI_TERRACE_PASSWORD__` (Wi-Fi de la terrasse, e-mail d'arrivee parking)
- `KEY_BOX_STUDIO_CODE` — injecte dans `__KEY_BOX_STUDIO_CODE__` (boite a cle du studio : confirmation, arrivee studio, e-mail de depart)
- `WHATSAPP_LINE` — ligne WhatsApp de contact (ex. `https://wa.me/41766738311`) ; injecte dans `__WHATSAPP_LINE__` (messages de confirmation et d'arrivee)
- `STUDIO_ADDRESS` — adresse du studio ; injecte dans `__STUDIO_ADDRESS__` (confirmation et arrivee studio). Accepte une chaine simple **ou** un objet JSON cle par langue (ex. `{"fr": "... Suisse", "en": "... Switzerland", "de": "... Schweiz"}`) ; pour le JSON, les langues sans cle reçoivent la valeur anglaise
- `SUMUP_API_BASE_URL`
- `SUMUP_MERCHANT_CODE`
- `SUMUP_API_KEY`
- `SUMUP_WEBHOOK_SECRET` — secret de webhook SumUp ; quand il est defini, `POST /api/booking/sumup/webhook` exige une signature HMAC-SHA256 valide (`x-sumup-webhook-signature`) sur le corps brut de la requete
- `INTERNAL_SYNC_TOKEN`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`
- `NTFY_TOPIC_URL` — URL du topic ntfy.sh pour les notifications push (nouvelles reservations, annulations, modifications, paiements confirmes)

## Hygiene repo public

Ce projet est sur un depot GitHub public.

Ne pas versionner :

- les vraies URLs ICS Booking.com ou Airbnb
- les `export_feed_token`
- les vrais IDs de Google Calendar prives
- les vraies valeurs de `wrangler.toml`
- les tokens admin et sync internes
- les secrets SumUp, Resend ou Google

Concretement :

1. garder `wrangler.toml.example` comme modele committe
2. garder le vrai `wrangler.toml` local uniquement
3. injecter les vraies URLs ICS et tokens de feed au deploiement ou via mise a jour D1 privee
4. verifier que les logs et reponses admin n'exposent jamais ces valeurs en clair

## Recuperer le `SUMUP_MERCHANT_CODE`

Le plus rapide et le plus fiable est de le recuperer via l'API SumUp avec la cle API privee.

Exemple :

```bash
curl https://api.sumup.com/v0.1/me \
  -H "Authorization: Bearer TON_SUMUP_API_KEY"
```

Dans la reponse JSON :

- utiliser `merchant_profile.merchant_code`

Important :

- utiliser la cle API privee creee dans `Cles API`
- ne pas utiliser la `Cle API publique`

## Frais de paiement actuellement appliques

Configuration produit retenue pour le parking :

- `PAYMENT_FEE_RATE = 0.025`
- `PAYMENT_FEE_FIXED_CHF = 0`

Justification :

- cartes de debit SumUp : `1.5 %`
- cartes de credit SumUp : `2.5 %`
- comme le type de carte n'est pas connu de facon exploitable avant paiement dans le funnel actuel, le systeme applique `2.5 %` a tous les paiements

## Mise en place locale suggeree

1. Copier `wrangler.toml.example` vers `wrangler.toml`
2. Remplacer le `database_id`
3. Remplir les placeholders prives pour les calendriers et tokens de feed si vous utilisez les migrations de seed
4. Creer la base D1
5. Executer la migration SQL
6. Configurer les variables d'environnement Pages / Workers

## Exemple de commandes

```bash
cp wrangler.toml.example wrangler.toml
wrangler d1 create candc-booking
wrangler d1 execute candc-booking --file=./migrations/0001_booking_schema.sql
```

Si la base D1 existe deja et a ete creee avant le passage aux calendriers Google configures par unite, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0002_unit_scoped_calendar_config.sql
```

Si la base D1 existe deja et doit maintenant supporter les reservations studio avec bebes et supplements invites, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0003_studio_pricing_and_infants.sql
```

Si la base D1 existe deja et doit maintenant fusionner l'ancienne remise `7+ nuits` dans les paliers `Remise long sejour`, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0008_merge_weekly_discount_into_long_stay_tiers.sql
```

Si la base D1 existe deja et doit maintenant passer la remise `7+ nuits` de `5 %` a `10 %`, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0009_raise_7_night_long_stay_discount.sql
```

Si la base D1 existe deja et doit maintenant pointer le calendrier Booking.com du parking vers la nouvelle URL iCal, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0011_update_parking_booking_ical_url.sql
```

Si la base D1 existe deja et doit maintenant pointer le calendrier Airbnb du studio vers la nouvelle URL iCal, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0013_update_studio_airbnb_ical_url.sql
```

Si la base D1 existe deja et doit maintenant mettre a jour les URLs iCal Booking.com (parking et studio), executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0014_update_booking_ical_urls.sql
```

Si la base D1 existe deja et doit supporter les blocages manuels de periodes depuis l'admin (colonne `note` sur `calendar_blocks`), executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0015_add_manual_calendar_block_note.sql
```

Si la base D1 existe deja et doit importer le calendrier Nomady du parking, executer aussi :

```bash
wrangler d1 execute candc-booking --file=./migrations/0016_add_parking_nomady_calendar.sql
```

Important :

- les migrations de seed contiennent des placeholders deliberes pour les valeurs sensibles
- remplacez-les uniquement dans un contexte prive avant execution
- ne recommitez jamais ces valeurs dans le depot public

## Binding D1 a faire dans Cloudflare Pages

Le projet de reservation ne peut pas fonctionner en production sans binding D1 sur le projet Pages.

Le binding attendu par le code est :

- nom exact : `DB`

Sans cela, les routes comme :

- `GET /api/booking/availability`
- `POST /api/booking/quote`
- `POST /api/booking/reservations`

renverront une erreur de type :

- `Missing D1 binding: DB`

Etapes manuelles dans Cloudflare :

1. ouvrir `Workers & Pages`
2. ouvrir le projet Pages du site
3. aller dans `Settings` -> `Bindings`
4. `Add` -> `D1 database`
5. definir `DB` comme `Variable name`
6. selectionner la base `candc-booking` ou la base D1 equivalente
7. enregistrer
8. redeployer le projet

Verifier ensuite :

- que les migrations ont bien ete executees
- que le binding existe bien sur l'environnement `Production`
- et si besoin aussi sur `Preview`

## Etat actuel

Le scaffold couvre :

- le modele multi-unite pour accueillir plus tard le studio sans refonte majeure
- des regles metier parametrables par unite via `rentable_units.settings_json`
- validation des payloads
- calcul des prix
- remises long sejour unifiees par unite, avec jusqu'a `4` paliers configurables dans l'admin
- gestion des periodes tarifaires par unite
- blocages manuels de dates par unite depuis l'admin (crees/supprimes avec note optionnelle), bloquant la reservation directe et exportes dans le flux ICS sortant
- creation d'une reservation `pending_payment`
- blocage calendrier associe a une unite pendant la fenetre de hold (configurable via `PENDING_PAYMENT_HOLD_MINUTES`)
- generation d'un token de gestion
- export ICS par unite : reservations confirmees + blocages manuels admin actifs (les holds non payes ne bloquent pas les OTA)
- creation d'un Hosted Checkout SumUp si les credentials sont configures
- webhook SumUp pour confirmer ou liberer la reservation selon le statut de paiement, avec re-verification de la disponibilite avant confirmation (anti-double-reservation : si conflit, remboursement et statut `conflict_refund_due` ou revert d'ajustement)
- re-verification "juste-a-temps" des flux OTA (toutes les sources ICS actives : booking, airbnb, nomady, vrbo, ...) a la creation d'une reservation, a la confirmation du paiement (initial ET complement d'ajustement) et a la reprise de paiement, en plus de la table `calendar_blocks` : ferme la fenetre de 20 min entre la vente OTA et son import ICS. Fail-open total (reseau, corps invalide, base) : ces erreurs ne bloquent jamais une reservation ni ne font echouer le webhook SumUp. Les sejours deja confirmes sont exclus de la relecture live (deja dans le flux d'export, ils peuvent etre re-miroites par l'OTA : la modification de dates reste donc sur le controle DB seul)
- sources de calendrier source-agnostiques : `getImportCalendarSources(env, null, unitCode)` liste toutes les sources ICS actives ; ne jamais coder en dur les noms d'OTA dans les appelants (une source future non-ICS devra fournir son propre resolveur de conflits)
- validation du corps ICS (`isIcsCalendarDocument`, fetch partage `fetchIcsText`) : une reponse non-calendaire (page d'erreur HTML, flux tronque) ne supprime plus les blocages OTA existants
- rapprochement apres import : alerte admin (e-mail + ntfy) si un bloc OTA chevauche une reservation directe confirmee ("us -> OTA" non preventable par iCal seul, seulement signale)
- webhook SumUp idempotent sur les conflits (`refundAlreadyRecorded`) : une redelivrance ne rembourse pas deux fois
- flux ICS sortant : les sejours en attente de paiement d'un AJUSTEMENT de dates (`pending_adjustment_payment`) sont inclus, sur la periode couvrant l'ancien et le nouveau sejour ; les holds de paiement initial restent exclus
- alarme `ota_feed_emptied` (log warning + e-mail/ntfy) quand un flux OTA revient a 0 evenement alors que des blocages a venir etaient stockes : les dates restent republiees, mais plus jamais en silence
- observabilite du controle live (`reportLiveOtaCheck`) : `ota_live_conflict` quand la relecture live bloque ce que la DB laissait passer (la classe exacte de l incident), `ota_live_check_degraded` quand aucune source n a pu etre verifiee (vente faite sur donnees DB seules)
- controle post-insertion dans `reservations.js` : la disponibilite est revue APRES la creation du hold (en excluant son propre bloc) et la perdante est annulee — ferme la course entre deux reservations directes simultanees (aucune contrainte DB ne la couvre)
- dates : les valeurs `DATE-TIME` d un flux ICS sont ramenees a la date locale du site (`TIMEZONE`) ; une fermeture a 22:30Z ne decale plus tout le bloc d une nuit
- reconciliation des paiements SumUp (`_lib/payment-reconciliation.js`) : le statut reel des checkouts restes `pending` en base est relu chez SumUp (webhook perdu), avant la liberation des holds, a l'ouverture de la page de gestion et avant toute reprise de paiement — un client encaisse n'est plus jamais declare expire ni invite a payer une seconde fois
- `return_url` d'un Hosted Checkout = URL du WEBHOOK, imposee par `createHostedCheckout` (SumUp y POSTe `CHECKOUT_STATUS_CHANGED`) ; `redirect_url` = retour du navigateur client
- reprise de paiement (`resume_payment`) avec re-verification de la disponibilite et renouvellement de la fenetre de hold
- expiration automatique des holds : statut `payment_expired`, e-mails de rappel et d'expiration, revert des ajustements non payes
- import Booking.com ICS par endpoint interne authentifie
- remplacement des blocages externes importes par unite
- journalisation des synchronisations dans `sync_logs`
- synchro Google Calendar par reservation confirmee
- mise a jour automatique Google Calendar depuis le webhook SumUp uniquement si `ENABLE_GOOGLE_CALENDAR_SYNC=true` et si la configuration Google est complete
- e-mail transactionnel de creation de reservation
- alerte admin dediee `admin_new_booking` a la creation (coordonnees completes, numero de piece d'identite masque, LPD/RGPD)
- e-mails de modification, annulation et rappel d'arrivee
- e-mails de rappel de paiement et d'expiration de paiement (hold)
- page client de gestion de reservation via lien magique
- mini interface admin protegee par token, avec coordonnees client par reservation (ligne "Details" depliable, numero de piece d'identite masque par defaut avec revelation sur demande) ; liste des reservations filtrable (periode : a venir / passees / toutes ; statut : actives payees par defaut, attention requise, fermees, toutes ; unite) — la vue par defaut montre les sejours a venir confirmes et payes, du plus proche de la date actuelle au plus lointain
- endpoint interne unifie pour lancer les jobs Booking ICS, arrival emails et validation OTA
- worker cron dedie dans `sync-worker/` sur un seul cron `*/20 * * * *` (limite de 5 crons par compte sur le plan Workers Free) couvrant :
  - sync OTA + maintenance des holds de paiement toutes les 20 minutes (`booking_ics` : rappels, expiration, emails)
  - e-mails d'arrivee, de depart et de demande d'avis, filtres en JS sur les fenetres locales (`08:00` / `18:00` / `12:00` `Europe/Zurich`), dedupliques via `email_logs`
  - verification funnel (`funnel_check`) toutes les 2 h a la minute 20
  - anonymisation quotidienne des donnees sensibles (`retention`) a `04:20` heure locale, au-dela de `SENSITIVE_DATA_RETENTION_MONTHS` mois apres la fin du sejour
- fallback d'e-mail d'arrivee immediat pour les reservations confirmees le jour meme apres 08:00 locale
- remboursements automatiques SumUp pour les cas eligibles, avec fallback `manual_refund_due` si la transaction n'est pas remboursable automatiquement
- tests metier dedies dans `scripts/booking-logic-tests.mjs`
- regles de prix et de validation : `scripts/booking-rules-tests.mjs`
- API de reservation de bout en bout (devis, reservation, webhook, page de
  gestion, admin) sur une vraie base SQLite construite depuis `migrations/`,
  avec SumUp, Resend et les calendriers OTA simules :
  `scripts/booking-handler-tests.mjs`

## Controle de securite recommande

Validation serveur :

- `POST /api/booking/quote` et `POST /api/booking/reservations` doivent rester valides uniquement sur la base des regles serveur
- ne pas faire confiance aux montants, remises, politiques d'annulation ou etats de paiement venant du client
- les payloads invites, remarques et longueurs vehicule doivent rester bornes cote serveur

Calendriers :

- ne pas exposer les vraies URLs ICS importees dans les logs, dashboards ou docs
- ne pas synchroniser de notes internes ou de prix confidentiels dans les flux ICS publics
- limiter les descriptions et resumes ICS au strict minimum de disponibilite

Paiement :

- la verification webhook doit continuer a relire l'etat du checkout via SumUp avant de confirmer une reservation
- utiliser exclusivement le hosted checkout pour ne jamais manipuler de donnees carte dans l'application

Cloudflare :

- activer du rate limiting ou WAF sur `POST /api/booking/reservations`
- activer du rate limiting ou WAF sur `POST /api/booking/quote`
- proteger `POST /api/booking/sumup/webhook` avec une regle dediee et, si possible, une allowlist de provenance
- restreindre `/api/internal/*` et `/api/admin/*` par token, et idealement par IP ou Access pour l'operations

Point de depart raisonnable :

- reservations : `10` requetes / minute / IP
- quote : `30` requetes / minute / IP
- webhook SumUp : faible bruit, journalisation, allowlist si faisable

Le scaffold ne couvre pas encore :

- la reactivation Google Calendar avec credentials complets
- l'observation continue des flux OTA tiers si un fournisseur renvoie un ICS vide ou incomplet

## Charges utiles attendues

### `POST /api/booking/quote`

```json
{
  "unitCode": "parking-space",
  "locale": "fr",
  "checkInDate": "2026-06-10",
  "checkOutDate": "2026-06-12",
  "vehicleType": "van",
  "adults": 2,
  "children": 1,
  "wcShowerRequested": true,
  "nonRefundableSelected": false
}
```

### `POST /api/booking/reservations`

```json
{
  "unitCode": "parking-space",
  "locale": "fr",
  "checkInDate": "2026-06-10",
  "checkOutDate": "2026-06-12",
  "vehicleType": "van",
  "adults": 2,
  "children": 1,
  "wcShowerRequested": true,
  "nonRefundableSelected": false,
  "guestFirstName": "Jean",
  "guestLastName": "Dupont",
  "guestEmail": "jean@example.com",
  "guestMobilePhone": "+41790000000",
  "guestAddressStreet": "Rue 1",
  "guestAddressZip": "1000",
  "guestAddressCity": "Lausanne",
  "guestAddressCountry": "CH",
  "guestDateOfBirth": "1990-01-01",
  "guestNationality": "CH",
  "guestIdDocumentNumber": "",
  "additionalGuests": [],
  "remarks": "Arrivee vers 18h",
  "acceptedTerms": true
}
```

Depuis `migrations/0012_add_guest_details_fields.sql`, les coordonnees du
client sont requises cote serveur : telephone mobile, adresse complete,
date de naissance et nationalite. Le numero de piece d'identite
(`guestIdDocumentNumber`) est obligatoire pour les voyageurs **non suisses**
(`guestNationality !== "ch"`), en lien avec l'obligation legale
d'enregistrement des voyageurs. Ces donnees sont stockees dans
`reservations` et jamais exposees dans les flux ICS publics.

## Etape recommandee suivante

1. configurer Resend (`RESEND_API_KEY`, `EMAIL_FROM`, `EMAIL_REPLY_TO`)
2. creer `ADMIN_ACCESS_TOKEN`
3. brancher un scheduler externe ou Cloudflare adapte vers `POST /api/internal/jobs/run`
4. si besoin, re-activer Google Calendar avec `ENABLE_GOOGLE_CALENDAR_SYNC=true` puis configurer le service account

## Extension studio

Le studio est maintenant expose publiquement sur le meme moteur.

Le socle permet deja :

- des periodes tarifaires propres au studio
- un flux Booking.com ICS dedie au studio
- un agenda interne separe si Google Calendar est re-active
- des champs specifiques studio comme les bebes
- une tarification specifique studio via `settings_json`

## Verification studio readiness

Etat actuel :

- pret pour un autre agenda Booking.com par unite
- pret pour d'autres tarifs via `rate_periods`
- pret pour des regles propres au studio via `settings_json`
- pret pour ne pas exiger les donnees vehicule sur les unites non parking
- le funnel studio public est deja expose

Ce qui restera a faire si besoin :

- completer les traductions des e-mails studio pour les langues restantes (es, pt, it, nl — actuellement EN/FR/DE)
- affiner les options et conditions propres au studio

## Synchronisation Booking ICS

Le flux d'import fonctionne par unite reservable.

Sources d'URL prises en charge :

- `external_calendar_sources.import_url` pour l'import par unite
- `external_calendar_sources.export_feed_token` pour l'export ICS par unite

Important :

- il n'y a plus de variable globale `BOOKING_ICS_*`
- cela evite toute ambiguite entre parking et studio
- le job importe toutes les sources ICS actives declarees en base pour l'unite
- `booking` est la source principale attendue
- `airbnb` peut aussi etre importe si une source active existe
- `nomady` est importe pour le parking si une source active existe
- l'interface admin presente donc un bouton generique de sync calendrier

Authentification requise :

- header `Authorization: Bearer <INTERNAL_SYNC_TOKEN>`
- ou header `x-internal-sync-token: <INTERNAL_SYNC_TOKEN>`

Exemple de charge utile :

```json
{
  "unitCode": "parking-space"
}
```

Si le body est vide, l'endpoint tente de synchroniser toutes les sources actives `booking` declarees en base.

Comportement :

- telecharge le flux ICS Booking
- parse les `VEVENT`
- remplace les blocages externes existants pour l'unite concernee
- journalise le resultat dans `sync_logs`

## Synchronisation Google Calendar

Par defaut, l'integration Google Calendar est desactivee pour limiter la dependance operationnelle.

Le systeme peut fonctionner uniquement avec :

- les e-mails transactionnels
- l'import / export ICS
- la mini interface admin

Le calendrier interne partage est alimente reservation par reservation.

Configuration necessaire :

- `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`
- un `google_calendar_id` renseigne sur l'unite concernee dans `rentable_units`

Important :

- il faut definir `ENABLE_GOOGLE_CALENDAR_SYNC=true` pour activer cette brique
- il faut partager le Google Calendar cible avec l'adresse e-mail du service account
- le service account doit avoir le droit de modifier les evenements

Declenchement :

- automatique apres paiement confirme via le webhook SumUp
- manuel ou de rattrapage via `POST /api/internal/sync/google-calendar`

Exemple de charge utile :

```json
{
  "reservationId": "REPLACE_WITH_RESERVATION_ID"
}
```

Contenu envoye dans l'evenement :

- nom complet du voyageur
- type de vehicule
- adultes et enfants
- remarques
- total et statut de paiement
- reference de reservation
- unite reservee

## Gestion client

Le lien magique de gestion pointe vers :

- `GET /booking/manage/:token`

L'API associee permet :

- lecture de la reservation
- previsualisation d'une modification
- modification des dates et de l'option WC-douche
- annulation si la politique le permet

Comportement actuel :

- si le nouveau total augmente, un checkout SumUp d'ajustement est cree
- si le nouveau total diminue, un remboursement manuel est marque comme du

## Interface admin minimale

La mini interface est exposee sur :

- `GET /admin/booking`

Elle consomme :

- `GET /api/admin/booking`
- `POST /api/admin/booking`

Fonctions en place :

- voir les reservations recentes
- voir les periodes tarifaires
- creer une periode tarifaire speciale
- voir les logs de synchro recents
- lancer manuellement le sync Booking.com
- lancer manuellement les e-mails d'arrivee
- regenerer le lien de gestion d'une reservation (bouton « New link »)
- enregistrer un depart anticipe (action `early_departure`, voir ci-dessous)

### Depart anticipe (early departure) — action admin

Standard Booking.com / Airbnb (« Modify booking » / « Change reservation ») :
lorsque des clients partent plus tot que prevu, l'hote **raccourcit la
reservation** au lieu d'annuler + recréer. Les nuits restantes sont liberees
immediatement sur le calendrier (disponibilite directe + feed ICS export, donc
les OTA rouvrent aussi les dates).

- action : `POST /api/admin/booking` `{ action: 'early_departure', reservationId,
  newCheckOutDate, refundUnusedNights, sendEmail }`
- pre-conditions : statut `confirmed` ou `modified` (non annulee, pas de
  paiement en attente) ; `check_in_date < newCheckOutDate < check_out_date`
- remboursement des nuits restantes : **a la discretion de l'hote**. Standard
  Booking.com : un tarif non remboursable n'est pas rembourse (case
  decochee par defaut dans l'UI), un tarif flexible l'est (case cochee).
  - `refundUnusedNights: true` → devis recalcule sur le sejour raccourci
    (meme machinerie que le flux client : `buildQuote` +
    `updateReservationBookingDetails`), delta negatif rembourse via
    `attemptAutomaticRefund` ; statut `modified`, ou `pending_refund` si le
    remboursement automatique n'a pu couvrir la totalite (relance manuelle).
  - `refundUnusedNights: false` → **aucun montant ne change** (coherence
    comptable : paye = total de la reservation) ; seules la date de depart et
    le bloc calendrier bougent. Statut inchange.
- e-mail client `booking_modification` : envoye seulement si
  `sendEmail: true` (sans lien de gestion — la page de gestion reste accessible
  via le lien deja detenu par le client) ; l'absence d'envoi est journalisee.
- ecarts volontaires vs le flux client (page de gestion) : le check-in peut
  etre dans le passe (un depart anticipe concerne par definition un sejour
  commence), pas de controle de sejour minimum, pas de relecture OTA live (la
  reservation est deja confirmee et exportee — regle DB-only du spec).
- journalisation : `sync_logs` type `early_departure` (statut `warning` si
  remboursement partiel/manuel a suivre), avec `payload_summary` contenant
  `previousCheckOutDate` / `newCheckOutDate` / `previousTotal` / `nextTotal` /
  `refund`. L'ancienne date de depart n'est conservee **que** la (la table
  `reservations` ne garde que l'etat courant) : c'est ce payload qui alimente
  le panneau « History » des details de reservation (cf. « Historique des
  reservations »).
- implementation : action `early_departure` dans
  `functions/api/admin/booking.js` + ligne « Early departure » dans le panneau
  de details de `/admin/booking` (date, case « Refund unused nights », case
  « Email guest », bouton « Apply » avec confirmation).

### Historique des reservations

Une modification de sejour ne doit pas effacer l'historique : `reservations` ne
conserve que l'etat courant, donc tout changement de dates doit laisser une
trace dans `sync_logs`.

- `sync_logs.reservation_id` (migration `0019`, indexee
  `(reservation_id, created_at DESC)`) : le lien vers la reservation etait
  jusqu'ici uniquement dans `payload_summary` JSON (ni filtrable ni joignable) ;
- `insertSyncLog` / `listRecentSyncLogs` / `listRecentEmailLogs`
  (`functions/_lib/db.js`) **retombent sur une requete sans la colonne** si la
  migration n'est pas encore appliquee : un deploiement de code precedent la
  migration ne doit jamais casser le journal ;
- types journalises avec `reservationId` : `early_departure`,
  `reservation_updated` (modification client), `reservation_cancelled`
  (annulation client), `payment_resumed` (relance apres echec de carte),
  `wc_confirmation`, `manage_token_rotation`, `email_resend`, `payment_conflict` ;
- UI : `/admin/booking` → « Details ▾ » d'une reservation → ligne « History »,
  chargee a la demande via `GET /api/admin/booking?history=<id>`. Une seule
  timeline triee, construite par `functions/_lib/reservation-history.js`
  (`buildReservationTimeline`, testee dans `scripts/booking-logic-tests.mjs`),
  qui fusionne trois sources :
  - `sync_logs` (evenements, avant/apres des dates et montants) ;
  - `email_logs` (e-mails + etat de remise Resend, `BOUNCED` explicite) ;
  - `payments` (initial / ajustement / remboursement : montant, devise, statut
    SumUp, reference de transaction).
  Le panneau « Recent sync logs » reste la vue globale (25 dernieres entrees,
  tous types) ;
- un flux client qui change les dates sans journaliser est un bug : toute
  nouvelle action touchant `check_in_date` / `check_out_date` / les montants
  doit ecrire un `sync_logs` avec au minimum `previousCheckOutDate` et
  `newCheckOutDate`.

### Lien de gestion (`manage token`) — regles d'usage

La table `booking_tokens` ne stocke que le hash SHA-256 du token : un lien ne
peut donc pas etre reenvoye tel quel. Toute emission de lien est donc soit
**additive** (un nouveau token, les precedents restent valides), soit
**rotative** (les precedents sont revoques).

Regle en vigueur : les flux automatiques ne rotent jamais.

| Emission | Effet sur les liens precedents |
| --- | --- |
| e-mail de confirmation (creation) | aucun (premier lien) |
| e-mail de rappel de paiement | aucun — le lien du client reste bon |
| e-mail de paiement expire | aucun — le lien du client reste bon |
| e-mail d'instructions d'arrivee (J-0) | aucun — le lien du client reste bon |
| action admin `rotate_manage_token` | **revocation** des liens precedents |
| annulation de la reservation (`cancelReservation`) | revocation |

Conséquence : une reservation peut avoir plusieurs liens valents en meme temps.
C'est voulu (le client peut avoir perdu son e-mail ou transmettre son lien au
support) et sans risque : `resume_payment` et `update` reverifient disponibilite,
tarif et permissions avant toute action.

Implementation :

- `createManageToken(env, reservationId)` — emission additive
  (`functions/_lib/db.js`) ;
- `createManageToken(env, reservationId, { rotate: true })` — emission rotative,
  reservee a l'action admin `rotate_manage_token`
  (`functions/api/admin/booking.js`) et a l'annulation ;
- action admin `rotate_manage_token` : regenere le lien d'une reservation non
  annulee, renvoie `{ ok, publicReference, manageUrl }` et journalise
  `manage_token_rotation` dans `sync_logs` **sans jamais logger le token** ;
- bouton « New link » dans la ligne « Details » de `/admin/booking` : confirmation
  explicite (« all previous links stop working ») puis affichage du nouveau lien
  (cliquable) ;
- garde-fou : `scripts/booking-logic-tests.mjs` echoue si `{ rotate: true }`
  apparait dans `functions/` hors de l'allowlist admin, et verifie que
  `createManageToken` sans `rotate` n'emet pas l'`UPDATE` de revocation.

Cas d'usage du bouton « New link » :

- le client a perdu son e-mail ou ne trouve plus son lien ;
- un lien a fuite (mauvais destinataire, partage dans un canal, capture d'ecran) ;
- le client a paye en especes et l'hote souhaite couper l'acces en ligne.

Pour un simple besoin de « renvoyer le lien » sans casser le lien du client :
utiliser le lien deja connu (e-mail, historique) — la regeneration revoque les
liens precedents, c'est le seul point d'attention.

## Webhook SumUp : `return_url` et reconciliation des paiements

Semantique SumUp (API Checkouts) — a ne jamais inverser :

- `return_url` : URL de **webhook** (« backend callback URL for checkout status
  notifications »). SumUp y POSTe `{"event_type":"CHECKOUT_STATUS_CHANGED","id":"<checkout id>"}` ;
  c'est le seul mecanisme d'abonnement aux evenements d'un checkout. En cas de
  reponse non-2xx, SumUp retente a 1 min, 5 min, 20 min puis 2 h.
- `redirect_url` : page ou le **navigateur** du client revient apres le paiement
  (3-D Secure / hosted checkout).

`createHostedCheckout` impose desormais `return_url` (`sumupWebhookUrl(config)`,
soit `${PUBLIC_BASE_URL}/api/booking/sumup/webhook`) : aucun appelant ne doit le
fournir, et `scripts/booking-logic-tests.mjs` verrouille cette valeur.

Incident 26.10 -> 24.11.2026 : le commit « fix SumUp return_url » avait remplace
`return_url` par la page de confirmation (en croyant qu'il s'agissait du retour
navigateur). Plus aucun webhook n'a donc ete delivre. Le 24.11 a 18:08,
`PARK-20270127-19C5ABBA` est payee (57.40 CHF encaisses a 18:08:27), le hold
expire a 18:40, le client recoit « reservation expiree » et son lien de gestion
lui propose de payer a nouveau. Aucune trace cote application : le POST de SumUp
partait vers une page GET (405/404), donc invisible dans `sync_logs`.

Garde-fous en place :

- **reconciliation** (`reconcileSumupPayments`, `_lib/payment-reconciliation.js`) :
  relit `GET /v0.1/checkouts/{id}` pour les paiements SumUp restes
  `pending`/`unknown`/`failed`, quel que soit le statut de la reservation
  (un checkout abandonne d'un sejour confirme ou annule peut reveler un double
  paiement) (fenetre
  `PAYMENT_RECONCILE_WINDOW_HOURS`, defaut 72 h). Le traitement applique est
  exactement celui du webhook (`applySumupCheckoutStatus`,
  `_lib/payment-confirmation.js`) : re-verification de la disponibilite, remboursement
  en cas de conflit, e-mails, ntfy, Google Calendar.
- la maintenance des holds reconcile **avant** de liberer : un client encaisse
  n'est plus expire. Si SumUp est injoignable, la liberation de CE hold est
  reportee d'un cycle (`skipReservationIds`) au lieu d'etre faite a l'aveugle.
- paiement encaisse apres liberation du hold : la reservation repasse
  `confirmed` et le client recoit l'e-mail `payment_received` (7 langues), qui
  lui dit explicitement d'ignorer l'e-mail d'expiration — sans cela il paierait
  une seconde fois via son lien.
- `resume_payment` et la page de gestion relisent le statut reel avant de
  proposer « payer maintenant » (retour `settled` / rechargement cote client) ;
  la page de confirmation le fait aussi, uniquement si le visiteur detient le
  cookie de gestion de CETTE reservation.
- une reconciliation qui rattrape un paiement declare expire envoie une alerte
  admin dedupliquee `sumup_payment_reconciled` (webhook perdu = a verifier dans
  le tableau de bord SumUp).
- action admin `reconcile_payments` (`/admin/booking` / `POST /api/admin/booking`)
  et action interne `reconcile_payments` pour une reparation manuelle, avec
  `reservationId` pour ignorer la fenetre de temps.
- **garde-fous d'etat** (`applySumupCheckoutStatus`) : un statut de checkout
  non paye (PENDING/FAILED/EXPIRED/CANCELLED) ne met a jour que sa ligne
  `payments` et ne touche **jamais** la reservation ni ses blocs (avant : un
  webhook FAILED tardif sur un ancien checkout repassait un sejour paye en
  `pending_payment`, puis la maintenance l'expirait) ; une ligne `paid` n'est
  jamais retrogradee ; `PAID` n'est applique que si la reservation l'attend
  (initial : `pending_payment` / `payment_expired` / `payment_setup_failed` ;
  ajustement : `pending_adjustment_payment`, dernier complement demande). Une redelivrance d'un
  checkout deja paye ne fait rien ; tout autre `PAID` (double paiement,
  paiement apres annulation) est enregistre, journalise `payment_unexpected`
  et declenche l'alerte `sumup_unexpected_payment:<checkout>` — la reservation
  n'est jamais ressuscitee, l'hote decide du remboursement.
- **detection du webhook muet** : le webhook journalise chaque reception
  (`sumup_webhook_received`). `checkSumupWebhookDelivery` (maintenance des
  holds) alerte `sumup_webhook_missing`, une fois par paiement, pour tout
  paiement passe `paid` depuis plus de 15 min sans aucun webhook recu depuis la
  creation du checkout. La reconciliation masque la panne aux clients ; ce
  controle garantit que l'hote, lui, la voit (l'incident a dure un mois sans
  alerte).
- **controle du `return_url` en production** : `createHostedCheckout` compare le
  `return_url` enregistre par SumUp a `sumupWebhookUrl` et alerte
  `sumup_return_url_mismatch` en cas d'ecart (le smoke test
  `npm run check:payment` cree un vrai checkout apres chaque deploiement).
- **signature** : `SUMUP_WEBHOOK_SECRET` n'est pas defini en production (le nom
  de l'en-tete de signature n'a jamais ete verifie aupres de SumUp). S'il l'est
  un jour, chaque rejet declenche l'alerte `sumup_webhook_rejected` au lieu
  d'echouer en silence. Le webhook ne fait de toute facon confiance qu'a
  `GET /v0.1/checkouts/{id}`, jamais au corps recu.

## Jobs internes

Le point d'entree unique est :

- `POST /api/internal/jobs/run`

Actions prises en charge :

- `booking_ics`
- `arrival_emails`
- `departure_emails`
- `review_emails`
- `validate_calendars`
- `funnel_check` — vérification de santé du funnel public (disponibilité + tarif, sans créer de réservation) ; en cas d'échec, un e-mail/push admin est envoyé (`functions/_lib/alerts.js`)
- `all`

Exemple :

```json
{
  "action": "all"
}
```

Important :

- les handlers serveur sont prets
- le declenchement automatique doit encore etre branche sur le mode de deploiement Cloudflare retenu
