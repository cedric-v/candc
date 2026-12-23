# Resume du projet C & C

## Etat actuel

Le repository contient maintenant deux couches principales :

- un site vitrine multilingue `Eleventy`
- un moteur de reservation en cours d'integration sur `Cloudflare Pages Functions`

## Fonctionnalites en place

### Site public

- pages marketing multilingues pour le parking et le studio
- support `fr`, `en`, `de`, `es`, `pt`, `it`, `nl`
- SEO de base : sitemap, hreflang, JSON-LD, robots
- CTA menant vers le funnel de reservation parking
- pages studio exposees avec lien vers le funnel de reservation direct

### Funnel de reservation parking

- page de reservation dediee par langue
- calcul de devis en direct via API
- selection des dates
- selection du type de vehicule
- adultes / enfants
- option WC-douche
- option non remboursable
- creation de reservation et redirection paiement si configure

### Funnel de reservation studio

- page de reservation dediee par langue
- calcul de devis en direct via API
- selection des dates
- adultes / enfants / bebes
- creation de reservation et redirection paiement si configure
- base `96.50 CHF` par nuit, annoncee `99 CHF` (frais de paiement inclus, hors taxe de sejour)
- `7 CHF` par adulte supplementaire et par nuit
- `5 CHF` par enfant supplementaire et par nuit
- bebes `0-2` gratuits
- parking gratuit pour `1` vehicule
- terrasse privative incluse
- sejour minimum de `4` nuites
- remise `20 %` des `16` nuits
- remise `25 %` des `30` nuits
- remise `30 %` des `60` nuits
- remise `10 %` non remboursable
- remise `10 %` des `7` nuits, desormais integree a `Remise long sejour`

### Longs sejours par unite

- parking :
  - `10 %` des `7` nuits
  - `20 %` des `16` nuits
  - `25 %` des `30` nuits
  - `30 %` des `60` nuits
- studio :
  - `10 %` des `7` nuits
  - `20 %` des `16` nuits
  - `25 %` des `30` nuits
  - `30 %` des `60` nuits

Important :

- l'ancienne ligne visuelle `Remise 7+ nuits` a ete retiree
- toutes les remises longues sont desormais fusionnees dans la seule ligne `Remise long sejour`
- l'admin permet de configurer jusqu'a `4` paliers par unite

### Backend reservation

- modele multi-unite dans `D1`
- unites preparees :
  - `parking-space`
  - `eco-studio`
- disponibilite par unite
- tarification par unite et periodes tarifaires
- creation de reservations `pending_payment`
- flux ICS sortant par unite (reservations confirmees + blocages manuels admin)
- integration SumUp active
- import Booking.com ICS active
- import Airbnb ICS egalement possible si une source active existe pour l'unite
- en prod actuelle, le studio dispose aussi d'une source Airbnb importee
- Google Calendar sync implemente mais desactive par defaut tant qu'il n'est pas explicitement reactive
- e-mails transactionnels localises selon la langue de reservation (textes studio dispo en FR, EN, DE ; fallback EN pour es, pt, it, nl)
- page client de gestion via lien magique
- mini interface admin par token
- alerte e-mail dediee `admin_new_booking` a la creation (coordonnees completes, numero de piece d'identite masque)
- coordonnees client completes consultables dans l'admin (ligne "Details" par reservation, numero de piece d'identite masque par defaut avec revelation sur demande)
- historique d'une reservation consultable dans l'admin ("Details" → "History") : une seule timeline triee fusionnant les evenements (`sync_logs`), les e-mails et leur etat de remise, et les paiements SumUp (initial / ajustement / remboursement avec montant, statut et reference de transaction) ; changements de dates (depart anticipe, modification client), annulations, remboursements, relances de paiement, liens regeneres, avec l'avant/apres des dates et des montants ; repose sur `sync_logs.reservation_id` (migration `0019`) et `GET /api/admin/booking?history=<id>`
- liste des reservations admin filtrable : a venir par defaut (sejours en cours et prochaines arrivees, la plus proche de la date actuelle en premier), filtres periode / statut (actives payees, attention requise, fermees) / unite
- anonymisation quotidienne des donnees sensibles (nationalite, date de naissance, numero de piece) 12 mois apres la fin du sejour (LPD/RGPD, job `retention`)
- endpoint interne pour jobs de sync et d'e-mails, y compris le mail d'arrivee localise et le mail de depart studio
- remboursements automatiques SumUp pour les annulations flexibles et les diminutions de total, avec fallback manuel si la couverture transactionnelle est insuffisante
- tableau de sante admin pour les sources calendaires et les jobs operationnels
- validation OTA manuelle via l'admin pour verifier import et export ICS
- blocages manuels de dates par unite depuis l'admin (creation/suppression avec note optionnelle), actifs immediatement pour la reservation directe et exportes dans le flux ICS sortant
- protection anti-surbooking : relecture en direct de tous les flux OTA (Booking, Airbnb, ...) aux moments critiques — creation, confirmation de paiement initial ET d ajustement, reprise de paiement — controle post-insertion contre la course entre deux reservations directes, et alertes admin dedupliquees `overbooking_detected` (chevauchement apres import), `ota_live_conflict` (quasi-surbooking bloque hors synchro), `ota_live_check_degraded` (aucune OTA verifiable) et `ota_feed_emptied` (flux OTA vide alors que des blocages existaient)
- couche agent-ready avec `llms.txt`, `site-context.json` et WebMCP sur les parcours publics de reservation parking et studio
- logique d'e-mail d'arrivee adaptee aux reservations de derniere minute : si la reservation est confirmee le jour meme apres 8h locale, l'e-mail d'arrivee part immediatement au lieu d'attendre le cron du lendemain

## Posture securite

- validation serveur des payloads de devis et reservation
- token de gestion client aleatoire, stocke uniquement sous forme de hash
- webhook paiement revalide contre SumUp avant confirmation
- routes admin et sync internes protegees par token dedie
- donnees sensibles (numero de piece d'identite, nationalite, date de naissance) jamais exposees en clair dans les e-mails (masquees) et anonymisees au-dela de la periode de conservation (voir la politique de confidentialite, `src/fr/legal.njk`)
- sync Google Calendar desactivee par defaut
- depot public assaini : les URLs ICS, feed tokens, IDs de calendrier et valeurs `wrangler.toml` reelles ne doivent pas etre committes
- protections Cloudflare attendues en production sur les endpoints d'ecriture, en particulier `POST /api/booking/reservations`

## Ce qui est important architecturalement

Le systeme n'est plus pense uniquement pour le parking.

Les elements suivants sont deja scopes par unite :

- calendriers externes
- tarifs par periode
- blocages de disponibilite
- references de reservation
- parametres metier via `settings_json`

Cela permet d'exposer parking et studio dans le meme moteur sans grosse migration de schema.

## Etat agent-ready

Le systeme est maintenant prepare pour deux usages agents distincts :

- usage hors navigateur via fichiers de contexte :
  - `llms.txt`
  - `/.well-known/site-context.json`
- usage en navigateur via WebMCP progressif

Surfaces WebMCP actuellement exposees :

- funnel parking public :
  - `check_parking_availability`
  - `quote_parking_stay`
  - `start_parking_reservation_checkout`
- funnel studio public :
  - `check_studio_availability`
  - `quote_studio_stay`
  - `start_studio_reservation_checkout`
- page de gestion client :
  - `update_existing_reservation`

Le back-office admin n'est pas expose comme surface WebMCP publique.

## Ce qui manque encore

- reactivation eventuelle de Google Calendar avec credentials finalises
- observation des flux OTA reels en production : un flux vide est desormais signale (`ota_feed_emptied`), reste a alerter sur les comptages importes incoherents et sur les sources qui ne repondent plus pendant plusieurs cycles

### Ameliorations envisagees (non planifiees)

- **Table d'audit `reservation_events`** (append-only) : `reservation_id`,
  `event_type`, `actor` (`customer` | `admin` | `system`), `before_json`,
  `after_json`, `created_at`, sans `UPDATE` ni `DELETE` applicatif. Aujourd'hui
  l'historique vit dans `sync_logs`, qui est un journal **operationnel**
  (imports ICS, jobs, alertes) : il n'est ni immuable ni concu pour produire une
  preuve en cas de litige client, de controle OTA ou de verification comptable
  (conservation 10 ans). A faire si le besoin de preuve opposable se concretise ;
  l'UI "History" pourrait alors lire les deux sources.
- **Alerte admin sur quota `ntfy` atteint** : un envoi push refuse
  (`429 limit reached: daily message quota reached`, plan gratuit ntfy.sh) est
  seulement journalise `sync_logs` en `failed`. Le 26.10.2026, deux notifications
  de reservation ont ete perdues sans que l'hote le sache. Prevoir une alerte
  deduitee (`sendAdminAlert`, cle dedupliquee) au premier `429` de la journee.

## Fichiers de reference

- `README.md`
- `BOOKING_SYSTEM_SPEC.md`
- `BOOKING_TECH_SETUP.md`
- `DEPLOYMENT.md`
- `AGENTS.md`
