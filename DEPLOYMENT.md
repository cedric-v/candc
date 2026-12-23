# Guide de deploiement - C & C

## Vue d'ensemble

Le projet combine :

- un site statique `Eleventy`
- des `Cloudflare Pages Functions`
- une base `Cloudflare D1`

Le build public continue de sortir dans `_site/`, mais le systeme de reservation depend aussi de bindings et de secrets Cloudflare.

## Prerequis

- Node.js 18+
- compte Cloudflare
- projet Cloudflare Pages
- base `D1`
- credentials externes si vous activez les integrations :
  - SumUp
  - Google Calendar

## Installation locale

```bash
npm install
```

## Developpement local

```bash
npm start
```

Le site est accessible sur `http://localhost:8080`.

## Build de production

```bash
npm run build
```

Le site genere est ecrit dans `_site/`.

## Optimisation des images

Les images source dans `src/assets/img/` sont pre-optimisees (redimensionnees et recompressees) pour :

- reduire la charge du pipeline responsif eleventy-img
- eviter que le repli `<img>` non responsif (si sharp ne charge pas au build) ne serve des fichiers de plusieurs Mo

```bash
npm run optimize:images
```

Regles :

- `fond-hero-*.jpg` -> 2000px max, JPEG q82
- `about-background.jpg` -> 1920px max, JPEG q80
- `gallery/` et `testimonials/` -> 1200px max, JPEG q80
- PNG -> palette 256 couleurs, niveau 9 (alpha conserve)

Au build, eleventy-img genere pour chaque image un `<picture>` responsif AVIF -> WebP -> JPEG (largeurs 150/300/600/900/1200), avec attributs `width`/`height` et `loading` dedies.

Si un `<img>` tombe en repli (image source non optimisee servie), verifier :

1. version de Node (voir ci-dessous)
2. purge du cache de build Cloudflare Pages

## Tests

```bash
npm test
```

Les smoke tests valident :

- les pages marketing principales
- les pages de reservation parking et studio
- le sitemap hreflang
- `robots.txt`

## Configuration Cloudflare Pages

Parametres recommandes :

- Framework preset : `None` ou `Eleventy`
- Build command : `npm run build`
- Build output directory : `_site`
- Node.js version : `18.17+` (le fichier `.nvmrc` du projet epingle la version `22`)

### Version de Node.js et generation d'images

Le build responsive des images (`src/assets/img` -> WebP/JPEG haches) repose sur `sharp`, qui exige Node `^18.17 || ^20.3 || >=21`.

Attention :

- `@11ty/eleventy` v3 fonctionne avec n'importe quelle version `>=18`
- si le build Cloudflare Pages utilise une version de Node comprise entre `18.0` et `18.16`, le build reussit mais `sharp` ne charge pas
- dans ce cas chaque `<img>` tombe en repli et renvoie l'image source non optimisee

Pour eviter ce cas, le fichier `.nvmrc` du projet force Node `22`. Cloudflare Pages respecte `.nvmrc` (ou la variable d'environnement `NODE_VERSION`). Si le reglage est fait au dashboard, verifier `Settings` -> `Environment variables` -> `NODE_VERSION`.

### Cache de build

Cloudflare Pages met en cache `node_modules` entre les builds. Si un build precedent a installe les binaires natifs de `sharp` pour une autre plateforme ou une autre version de Node, le cache peut devenir invalide et `sharp` echoue silencieusement.

Si les images reviennent a des `<img>` simples (non optimises) apres un deploiement :

1. verifier que la version de Node respecte `.nvmrc` / `NODE_VERSION`
2. purger le cache de build puis relancer le build (bouton `Retry deployment` avec l'option de vider le cache dans le dashboard)

Note : meme si `sharp` echoue, le site reste fonctionnel : le repli utilise des chemins absolus (`/assets/img/...`), donc les images source s'affichent quand meme.

### Cache des feuilles CSS et lightbox

La feuille CSS est servie avec un cache long et immutable (`/assets/*`). Le template `src/_includes/base.njk` ajoute donc un hash du contenu a l'URL de la feuille (`styles.css?v=<hash>`). Apres toute modification CSS, le hash doit changer dans le HTML genere ; cela force les navigateurs et le cache Cloudflare a demander le nouvel asset.

Le lightbox utilise une image placeholder HTML de `1x1` pixel avant le clic. Le CSS de `.lightbox-container img` doit conserver `width: auto` et `height: auto` (avec `!important` si necessaire) afin que les attributs `width="1" height="1"` du placeholder ne limitent pas l'image chargee au clic.

Verification post-deploiement :

```bash
curl -sS https://candc.ch/fr/parking/ | grep -o 'styles.css?v=[^" ]*' | head -1
curl -sS 'https://candc.ch/assets/css/styles.css?v=<hash>' | grep -A5 'lightbox-container img'
```

Si le domaine personnalise sert encore un ancien hash apres un nouveau deployment, verifier d'abord le deployment Pages actif et l'URL de la feuille CSS dans le HTML de `candc.ch`. Un sous-domaine de deployment Pages peut servir la bonne version alors que le cache du domaine personnalise n'est pas encore actualise ; recharger l'URL avec le nouveau hash permet de confirmer l'asset attendu.

## Configuration booking backend

Copier d'abord :

```bash
cp wrangler.toml.example wrangler.toml
```

Puis :

1. creer ou lier la base D1
2. remplacer `database_id`
3. appliquer les migrations SQL
4. configurer les variables d'environnement et secrets Cloudflare

Exemple :

```bash
wrangler d1 create candc-booking
wrangler d1 migrations apply candc-booking --remote
```

### Appliquer les migrations D1 : `migrations apply`, pas `d1 execute --file`

Toujours passer par `wrangler d1 migrations apply`, qui enregistre chaque
migration appliquee dans la table `d1_migrations` :

```bash
# verifier ce qui reste a appliquer (lecture seule)
wrangler d1 migrations list candc-booking --remote

# appliquer
wrangler d1 migrations apply candc-booking --remote
```

Ne jamais passer une migration a la main avec
`wrangler d1 execute --file=./migrations/...` : le SQL s'execute mais rien
n'est enregistre dans `d1_migrations`. Le suivi diverge alors de la realite et
un `migrations apply` ulterieur tente de rejouer des `ALTER TABLE ADD COLUMN`
qui echouent en `duplicate column`, ou pire, rejoue des `UPDATE` de tarifs.

Etat constate le 02.11.2026 : les migrations `0007_long_stay_discount_tiers` a
`0017` avaient ete appliquees a la main et n'etaient pas enregistrees.
`d1_migrations` a ete complete par un `INSERT OR IGNORE` des 11 noms concernes
(apres verification en base de chaque effet : colonnes invite, `note`,
`delivery_status`, source Nomady, paliers long-stay, URLs iCal) ;
`migrations list` renvoie desormais `No migrations to apply!`.

Detail a connaitre : deux fichiers portent le prefixe `0007`
(`0007_add_parking_may_2026_rate.sql` et `0007_long_stay_discount_tiers.sql`).
Wrangler suit les migrations par **nom de fichier** : les deux sont enregistrees,
ne pas renommer l'une des deux sans mettre a jour `d1_migrations` en meme temps.
La prochaine migration libre est `0021` (`0020_lower_studio_base_rate_to_96_50.sql`
passe le tarif de base du studio a 96.50 CHF : l'appliquer AVANT de deployer les
textes qui annoncent 99 CHF ; `0019_add_sync_log_reservation_id.sql`
ajoute `sync_logs.reservation_id`, appliquee le 18.11.2026 et enregistree par
`migrations apply` ; `0018_raise_parking_base_rate_to_22.sql` est reservee a
l'augmentation du tarif de base du parking a 22 CHF / nuit).

### Binding D1 obligatoire sur Cloudflare Pages

Important :

- le code attend un binding D1 nomme exactement `DB`
- sans ce binding, l'API renvoie une erreur du type `Missing D1 binding: DB`
- apres ajout du binding, il faut redeployer le projet Pages

Etapes dans l'interface Cloudflare Pages :

1. ouvrir `Workers & Pages`
2. selectionner le projet `candc.ch`
3. aller dans `Settings` -> `Bindings`
4. cliquer `Add` -> `D1 database`
5. mettre `DB` comme `Variable name`
6. selectionner la base D1 de reservation
7. enregistrer
8. redeployer le projet

Si tu utilises les environnements `Production` et `Preview`, verifie le binding dans les deux environnements si necessaire.

Sources :

- [Cloudflare Pages bindings](https://developers.cloudflare.com/pages/functions/bindings/)
- [Cloudflare Pages Wrangler configuration](https://developers.cloudflare.com/pages/functions/wrangler-configuration/)

## Variables et secrets a configurer

Variables non secretes possibles :

- `PUBLIC_BASE_URL` — requis, base de l'URL publique du site
- `DEFAULT_BOOKING_UNIT_CODE` — code d'unite par defaut (`parking-space`)
- `TOURIST_TAX_ADULT_CHF`
- `WC_SHOWER_CLEANING_FEE_CHF`
- `PAYMENT_FEE_RATE`
- `PAYMENT_FEE_FIXED_CHF`
- `TIMEZONE`
- `DEFAULT_CHECK_IN_TIME`
- `DEFAULT_CHECK_IN_END_TIME`
- `DEFAULT_CHECK_OUT_TIME`
- `ENABLE_GOOGLE_CALENDAR_SYNC` — `true` pour activer la synchronisation Google Calendar (sinon `false`)
- `MIN_STAY_NIGHTS_PARKING_SPACE`
- `MIN_STAY_NIGHTS_ECO_STUDIO`
- `ADMIN_NOTIFICATION_EMAIL` — destinataire en copie de chaque e-mail transactionnel
- `EMAIL_FROM` — expediteur des e-mails transactionnels (format `Nom <adresse@domaine>`) ; requis, l'envoi est desactive tant qu'il manque
- `EMAIL_REPLY_TO` — adresse de reponse ; si absente, les reponses partent vers l'expediteur
- `GARAGE_INSTRUCTIONS` — JSON objet cle par code de langue (`fr`, `en`, `de`, `es`, `pt`, `it`, `nl`) ; injecte le contenu du placeholder `__GARAGE_INSTRUCTIONS__` dans l'e-mail d'arrivee parking. Valeur `{}` = aucune instruction. Le JSON doit rester valide : les retours a la ligne dans un texte doivent etre echappes en `\n` (des retours a la ligne bruts rendent le JSON invalide et l'instruction est silencieusement ignoree).
- `WHATSAPP_LINE` — ligne WhatsApp de contact ; injecte dans `__WHATSAPP_LINE__` des e-mails
- `STUDIO_ADDRESS` — adresse du studio ; injecte dans `__STUDIO_ADDRESS__` (confirmation et arrivee studio). Accepte une chaine simple **ou** un objet JSON cle par langue (`fr`/`en`/`de`...) pour localiser le nom du pays ; les langues sans cle reçoivent la valeur anglaise
- `KEY_BOX_STUDIO_CODE` — code de la boite a cle studio ; injecte dans `__KEY_BOX_STUDIO_CODE__`
- `REVIEW_LINK_PARKING` — lien d'avis Google pour le parking ; injecte dans `__REVIEW_LINK__` de l'e-mail de demande d'avis. Configuree comme variable Cloudflare Pages (production + preview) : https://g.page/r/CbsI1IDQnZP4EBM/review
- `REVIEW_LINK_STUDIO` — lien d'avis Google pour le studio ; injecte dans `__REVIEW_LINK__` de l'e-mail de demande d'avis. Configuree comme variable Cloudflare Pages (production + preview) : https://g.page/r/Ca5HhJ5WSkT6EBM/review
- `SUMUP_API_BASE_URL`

Variables de **build** Eleventy (non secretes, exposees aux templates au moment
ou Cloudflare Pages compile le site — cf. `eleventy.config.js`) :

- `GA_MEASUREMENT_ID` — ID de mesure GA4, injecte dans le snippet consent-gated
de `src/_includes/base.njk` ; placeholder `G-XXXXXXXXXX` si absent (jamais de
valeur reelle commitee)
- `TURNSTILE_SITE_KEY` — site key publique du widget Cloudflare Turnstile pour
le formulaire de contact (`data-turnstile-sitekey` sur les pages contact).
Widget cree et **actif en production** (site key `0x4AAAAA...` definie en
variable de build Pages). Le secret correspondant `TURNSTILE_SECRET_KEY` est
un secret Pages functions : la verification serveur ne s'active que lorsque
celui-ci est defini — c'est le cas en production (verifie via
`wrangler pages secret list`).

Secrets ou valeurs sensibles (liste des secrets du projet) :

- `SUMUP_API_KEY`
- `SUMUP_MERCHANT_CODE`
- `SUMUP_WEBHOOK_SECRET` — verifie la signature HMAC-SHA256 du webhook SumUp
- `INTERNAL_SYNC_TOKEN`
- `ADMIN_ACCESS_TOKEN`
- `RESEND_API_KEY`
- `TURNSTILE_SECRET_KEY` — verification serveur du captcha contact (actif en
production). ATTENTION : absent de `secrets.local.json` — `npm run
secrets:push` ne le restaurerait PAS en cas de perte ; recuperer la valeur
dans le dashboard (Pages → Settings → Environment variables) ou la
regenerer depuis le widget Turnstile et l'ajouter au fichier local.
- `NTFY_TOPIC_URL` — URL du topic ntfy.sh pour les notifications push hote
- `WIFI_STUDIO_PASSWORD` — mot de passe Wi-Fi devant le garage (`__WIFI_STUDIO_PASSWORD__`)
- `WIFI_TERRACE_PASSWORD` — mot de passe Wi-Fi de la terrasse (`__WIFI_TERRACE_PASSWORD__`)
- `KEY_BOX_STUDIO_CODE` — boite a cle du studio
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`

Configurer un secret depuis la CLI (wrangler authentifie) :

```bash
npx wrangler pages secret put SUMUP_MERCHANT_CODE --project-name candc-ch
```

Le terminal demande la valeur (interactif, rien n'est logge).

Piège important : un secret ajoute/modifie ne s'applique qu'aux **nouveaux deployments**. Apres tout ajout de variable ou secret, relancer un deployment (push git, bouton `Create deployment`, ou `wrangler pages deploy`).

Verifier les secrets configures :

```bash
npx wrangler pages secret list --project-name candc-ch
```

> Attention : `secret list` ne montre que les noms des cles, PAS si une valeur est reellement stockee. Le seul moyen fiable de verifier que les valeurs sont bien injectees dans le deployment actif est `npm run check:payment`.

### Rotation d'un secret (ex. `ADMIN_ACCESS_TOKEN`)

Ne JAMAIS modifier un secret via le dashboard (voir le piège ci-dessous : la
carte complete est reecrite et les autres secrets partent avec une valeur
vide). Procedure en 3 etapes :

1. mettre a jour la valeur dans `secrets.local.json` (gitignored ; garder les
   autres cles intactes) ;
2. `npm run secrets:push` — restaure TOUS les secrets via la CLI (y compris
   ceux que l'edition d'une autre cle aurait ecrases) ;
3. deployer (merge d'une PR sur `main` — le projet est git-connected, l'API
   Cloudflare ne peut pas relancer un build) puis verifier :

```bash
# nouveau token -> 200 attendu ; ancien token -> 401 attendu
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "x-admin-token: <NOUVEAU_TOKEN>" \
  https://candc.ch/api/admin/booking
npm run check:payment
```

Si l'ancien token a fuite (ex. passe en query string d'une URL), le traiter
comme compromis : le faire tourner + purger l'entree de l'historique du
navigateur. Cas particulier : `TURNSTILE_SECRET_KEY` n'est PAS dans
`secrets.local.json` — s'il a ete vide par une edition dashboard, le
generer depuis le widget Turnstile puis le poser a la main :
`npx wrangler pages secret put TURNSTILE_SECRET_KEY --project-name candc-ch`
(la CLI, elle, ne vide rien).

### Processus recommande (ne plus jamais toucher le dashboard pour les env vars)

> **Cause racine des pannes repetees** : toute modification des variables d'environnement dans le dashboard Cloudflare reecrit la carte complete des env vars et enregistre les secrets avec une valeur VIDE — les valeurs des secrets sont silencieusement perdues (le bug « Reservation creee, mais le paiement n'est pas encore configure »). Les deployments eux-memes ne perdent jamais les secrets : seules les edits dashboard/API de la carte complete en sont la cause (confirme le 3 aout 2026 : l'ajout de `REVIEW_LINK_PARKING`/`REVIEW_LINK_STUDIO` a vide les 9 secrets).

Donc :

1. **Secrets** : editer `secrets.local.json` (gitignore ; modele : `scripts/secrets.local.example.json`), puis restaurer TOUS les secrets en une commande :

   ```bash
   npm run secrets:push
   ```

2. **Variables non secretes** : les changer avec le script de merge PATCH (jamais le dashboard) :

   ```bash
   node scripts/set-env-var.mjs KEY VALUE
   node scripts/set-env-var.mjs REVIEW_LINK_PARKING "https://g.page/r/CbsI1IDQnZP4EBM/review"
   ```

3. **Apres tout changement de variable ou de secret** : deployer (push) puis verifier :

   ```bash
   npm run check:payment
   ```

4. Verifier automatiquement apres chaque deployment : `npm run check:payment` (exit 0 = paiement actif, exit 1 = secrets non lies).

### CI avant deploiement et protection de branche

Le workflow `.github/workflows/ci.yml` tourne sur chaque pull request et sur
chaque push sur `main` : audit des dependances de prod (`npm audit --omit=dev`),
build (`npm run build`) et suite complete de tests (`npm test`). Aucun secret
requis. Le check du funnel de paiement live reste exclusivement dans
deploy-check (il exige le site en prod + les secrets SumUp).

Protection de branche `main` (branche protegee, cf. Settings -> Branches) :

- changement uniquements via pull request ; checks obligatoires :
  `Build & test` (ci.yml) et `scan` (gitleaks) ; branches a jour obligatoire ;
- force-push et suppression interdits ; applique aussi aux admins ;
- parade d'urgence : desactiver temporairement la regle dans le dashboard
  GitHub (Settings -> Branches) puis la reactiver.

Workflow complet : PR -> ci.yml bloque avant merge -> merge -> build CF Pages
-> deploy-check.yml (tests + funnel paiement live) -> gitleaks.

### Renovate bot

Les mises a jour de dependances passent par Renovate (`renovate.json`) :

- `devDependencies` : minor + patch en **auto-merge** (la protection de branche
garantit que la CI est verte avant le merge) ; majors en revue manuelle ;
- `dependencies` de prod (eleventy et al.) : **jamais** auto-merge, revue
humaine systematique ;
- GitHub Actions workflows : patch/minor auto-merge ;
- lockfile maintenance hebdomadaire ; planification mardi matin (Europe/Zurich).

Pre-requis deja en place : option depot **Allow auto-merge** activee et
`platformAutomerge` dans la config Renovate — sinon l'auto-merge Renovate
degrade silencieusement vers un simple commentaire sur la PR.

### Verification automatique post-deploiement (GitHub Actions)

Le workflow `.github/workflows/deploy-check.yml` se declenche a chaque push sur
`main` (ce qui deploie aussi Cloudflare Pages) et verifie :

1. que le deployment Pages du commit est en ligne (attente active) ;
2. que le site build (`npm run build`) et que les tests locaux passent
   (`npm test`) ;
3. que le funnel de paiement en ligne repond correctement
   (`npm run check:payment` — cree puis annule une reservation de test et
   verifie le lien de checkout SumUp).

Tout echec fait echouer le workflow (visible dans l'onglet Actions de GitHub).

Comportements de l'attente (`scripts/wait-for-pages-deploy.mjs`) et pourquoi :

- build encore en cours (`queued` / `initialize` / `build`) : on attend jusqu'a
  `TIMEOUT_MS` (25 min par defaut), soit plus que la limite de build Cloudflare
  (20 min) : un build bloque doit etre vu echouer, pas expire avant ;
- build en echec (ex. `build exceeded the time limit`) : le workflow echoue
  immediatement — c'est le signal utile ;
- deployment **`skipped`** : Cloudflare n'a jamais construit ce commit, un push
  plus recent l'a supplante. Attendre ce deployment echouerait a coup sur, donc
  le script verifie le deployment **canonique** (celui qui sert `candc.ch`) et
  l'accepte s'il contient le commit (`git merge-base --is-ancestor`, d'ou le
  `fetch-depth: 0` du checkout) ; sinon il continue d'attendre.

Historique : avant ce correctif (18.11.2026), un deployment `skipped`
(`42560570`) et un deployment reste `queued` derriere un build bloque
(`f084c491`) faisaient echouer deploy-check sur un simple timeout d'attente de
600 s — trois runs rouges d'affilee et plus aucun `check:payment` execute.

Pour que le workflow attende **exactement** le deployment du commit (au lieu
d'un delai fixe de 4 min), ajouter un secret de depot `CF_API_TOKEN` :

- token Cloudflare avec permissions `Pages > Read` et `Account > Read`
  (cree dans le dashboard Cloudflare : My Profile -> API Tokens) ;
- sans ce secret, le workflow attend 4 min puis teste quand meme (le
  deployment est normalement termine en ~2-3 min).

> **Sauvegarde du jeton** : GitHub n'affiche plus jamais la valeur d'un
> secret apres creation (elle est masquee). Gardez-en une copie locale dans
> `secrets.local.json` sous la cle `_CF_API_TOKEN_GITHUB` (cle ignoree par
> `npm run secrets:push`) et/ou dans un gestionnaire de mots de passe — c'est
> le seul moyen de la restaurer si le secret GitHub est ecrase. Ce jeton est
> un secret **GitHub**, pas un secret Cloudflare Pages : les edits de
> variables d'environnement du dashboard Cloudflare ne peuvent pas l'ecraser.

### Alertes admin en cas d'erreur

Le backend envoie un e-mail a `ADMIN_NOTIFICATION_EMAIL` (defaut
bonjour@candc.ch) **et** un push ntfy quand une erreur serveur survient sur
le funnel de reservation (creation de reservation, checkout ou webhook
SumUp, disponibilite, tarif). De duplication : 1 alerte max / cle / 30 min.
`npm run check:payment` + le workflow post-deploiement + la verification
periodique `funnel_check` (toutes les 2 h via le cron) couvrent les
regressions entre deux deploiements.

> `NTFY_TOPIC_URL` doit etre une URL complete (`https://ntfy.sh/mon-topic`).
> Une valeur sans `https://` echoue sur `fetch()` ; le code la normalise
> automatiquement depuis le correctif du 12 aout 2026.

Valeurs actuelles recommandees pour le parking :

- `PAYMENT_FEE_RATE=0.025`
- `PAYMENT_FEE_FIXED_CHF=0`

Raison :

- SumUp facture 1.5 % sur les cartes de debit et 2.5 % sur les cartes de credit
- tant qu'on ne distingue pas de facon fiable le type de carte avant paiement, le projet applique `2.5 %` a tous les paiements

## Fichiers de configuration statiques

Cloudflare Pages prend toujours en charge :

- `_headers`
- `_redirects`

Ces fichiers sont copies depuis `src/` vers `_site/`.

## Integrations externes

### Booking.com ICS

- chaque unite reservable peut avoir sa propre source ICS
- l'import est stocke en base dans `external_calendar_sources.import_url`
- l'export ICS est resolu par `external_calendar_sources.export_feed_token`
- il n'y a plus de variable globale `BOOKING_ICS_*`, pour eviter les confusions entre parking et studio

### SumUp

- checkout heberge
- webhook de confirmation de paiement
- credentials requis avant usage reel

Les deux secrets suivants sont requis ensemble pour activer le checkout heberge :

- `SUMUP_API_KEY`
- `SUMUP_MERCHANT_CODE`

Si l'un des deux manque, la reservation est creee (statut `pending_payment`) mais la reponse API contient `payment.status = "configuration_required"` et le front affiche `Booking created, but payment is not configured yet.`. Aucun lien de paiement n'est alors genere.

Recuperation du `SUMUP_MERCHANT_CODE` :

```bash
curl https://api.sumup.com/v0.1/me \
  -H "Authorization: Bearer TON_SUMUP_API_KEY"
```

Puis lire :

- `merchant_profile.merchant_code`

Alternative : le merchant code figure aussi dans `payments.raw_payload` en base D1 (champ `merchant_code` des reponses SumUp) :

```bash
npx wrangler d1 execute candc-booking --remote --command \
  "SELECT raw_payload FROM payments WHERE raw_payload IS NOT NULL ORDER BY created_at DESC LIMIT 1;"
```

Verifier que le paiement est bien actif de bout en bout (reponse attendue : `payment.hostedCheckoutUrl` non null) :

Le plus simple : un script dedie cree une reservation factice a +45 jours, verifie qu'un lien de paiement SumUp est genere, puis annule la reservation automatiquement :

```bash
npm run check:payment
```

Options : `BASE_URL`, `UNIT_CODE`, `OFFSET_DAYS` (voir `scripts/check-live-payment.mjs`).

Alternative manuelle (curl) :

```bash
curl -s -X POST https://candc.ch/api/booking/reservations \
  -H 'content-type: application/json' \
  -d '{"unitCode":"parking-space","locale":"fr","checkInDate":"2026-09-01","checkOutDate":"2026-09-03","adults":1,"children":0,"infants":0,"vehicleType":"standard_car","wcShowerRequested":false,"nonRefundableSelected":false,"guestFirstName":"Test","guestLastName":"Test","guestEmail":"test@example.com","guestMobilePhone":"+41790000000","guestAddressStreet":"Rue 1","guestAddressZip":"1000","guestAddressCity":"Lausanne","guestAddressCountry":"CH","guestDateOfBirth":"1990-01-01","guestNationality":"CH","guestIdDocumentNumber":"","additionalGuests":[],"remarks":"","acceptedTerms":true}'
```

> **Piege connu (important)** : toute modification des variables d'environnement non secretes dans le dashboard Cloudflare (ou via PATCH API) peut **vider les valeurs des secrets** du projet, sans les supprimer des listes. Les deployments suivants partent alors avec des secrets vides (`payment.status = "configuration_required"`, emails `skipped`). Apres chaque edition d'env vars dans le dashboard :
>
> 1. re-poser TOUS les secrets ci-dessus (la liste des 9 secrets se trouve dans `wrangler.toml.example` et ci-dessous) ;
> 2. redeployer (push, meme vide) ;
> 3. verifier avec `npm run check:payment`.

Important :

- utiliser la cle privee issue de `Cles API`
- ne pas utiliser la `Cle API publique`

### Google Calendar

- utiliser un service account
- stocker le calendrier cible par unite dans `rentable_units.google_calendar_id`
- partager le calendrier cible avec l'adresse e-mail du service account
- donner le droit de modifier les evenements

### Resend

- utilise pour les e-mails transactionnels
- requis si vous voulez :
  - l'e-mail instantane de reservation
  - les e-mails de modification / annulation
  - le rappel automatique d'arrivee

Variables :

- `RESEND_API_KEY` (secret)
- `EMAIL_FROM` — expediteur (format `Nom <adresse@domaine>`), requis : l'envoi est desactive tant qu'il manque
- `EMAIL_REPLY_TO` — adresse de reponse ; si vide, les reponses partent vers l'expediteur

### Admin

- la mini interface est accessible sur `/admin/booking`
- un token explicite est attendu via `ADMIN_ACCESS_TOKEN`
- la section `Long-stay discounts` permet maintenant de configurer jusqu'a `4` paliers par unite
- le formulaire affiche un feedback local de sauvegarde (`saving`, `success`, `error`)

### Jobs internes

- `POST /api/internal/jobs/run` peut lancer :
  - le sync Booking.com ICS
  - les e-mails d'arrivee
  - les e-mails de depart (studio, la veille a 18:00)
  - les e-mails de demande d'avis (jour du depart a 12:00)
  - la validation manuelle des feeds OTA
  - toutes en une seule execution (action `all`)

Important :

- le backend des jobs est pret
- le declenchement automatique est assure par le Worker Cloudflare `candc-cron-sync` (situe dans `sync-worker/`)
- ce Worker tourne sur **un seul cron `*/20 * * * *`** (le plan Workers Free limite a `5` crons par compte, partages entre tous les workers du compte) et déclenche toutes les 20 minutes :
  - `booking_ics` : sync calendrier OTA + maintenance des holds de paiement (rappel, expiration, e-mails)
  - e-mails d'arrivee, de depart et de demande d'avis, filtres en JS sur `08:00` / `18:00` / `12:00` locale `Europe/Zurich`, dedupliques via `email_logs`
- ce Worker requiert la variable secrete `INTERNAL_SYNC_TOKEN`
- en cas de reservation confirmee le jour meme apres 08:00 locale, l'e-mail d'arrivee est envoye immediatement par fallback sans attendre le prochain cron
- l'interface admin expose aussi :
  - un tableau de sante des sources calendaires
  - l'etat des derniers jobs operationnels
  - une action `Validate OTA feeds` pour verifier import et export ICS sans attendre un cron

### Formulaire de contact (`functions/api/contact.js`)

Endpoint public `POST /api/contact/` utilise par les 7 pages
contact `<locale>/contact.njk` (include partage
`src/_includes/contact-section.njk`, logique client
`src/assets/js/contact-form.js`, libelles dans `translations.json`
sous `contactForm.*`) :

- envoi via Resend (`RESEND_API_KEY` + `EMAIL_FROM`, memes secrets que les
e-mails transactionnels) vers `ADMIN_NOTIFICATION_EMAIL` (defaut
bonjour@candc.ch), avec `reply_to` = visiteur et accuse de reception localise ;
- anti-spam : honeypot silencieux, time-trap (< 1,5 s refuse), validation
serveur stricte (sujets whitelistes), rate limit IP/e-mail 1 h via le binding
KV `CONTACT_KV` (fail-open si le KV est indisponible,
et Turnstile est vérifié avant pour que les bots ne consomment pas de quota) ;
le namespace KV est **partagé avec le projet cedric-v** (bindings
`CONTACT_KV` + `NEWSLETTER_KV` de cedricv.com) — les clés de candc sont
préfixées `candc:contact:` (cedric-v utilise `cedricv:contact:` /
`cedricv:newsletter:`), ce qui isole les compteurs de rate limit ;
le meme binding limite les reservations directes a 10 par heure et par IP ou
e-mail (cles `candc:booking:`, voir `functions/_lib/rate-limit.js`) ;
- Cloudflare Turnstile : verification automatiquement activee si
`TURNSTILE_SECRET_KEY` est defini (cf. variable de build
`TURNSTILE_SITE_KEY` ci-dessus) ; sans secret, elle est simplement sautee.

## Notes importantes

- le systeme est deja concu pour supporter ensuite le studio dans le meme moteur
- la reservation parking est la premiere UX exposee
- les e-mails transactionnels, la page client de gestion et la mini interface admin sont deja en place
- la principale integration encore incomplete cote exploitation reste Google Calendar si les credentials Google ne sont pas encore finalises
