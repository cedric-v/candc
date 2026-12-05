# TODO — candc

Backlog non bloquant. Les garde-fous SEO déjà en place sont décrits dans `README.md` et dans le vault.

## SEO — meta robots et Aperçus IA (2026-12-05)

- [ ] **Vendorer `seo-guard` dans ce dépôt** : la copie autonome de `tools/seo-guard` n'existe pas ici (`scripts/seo-audit.mjs` absent), donc la balise meta robots n'est contrôlée par rien — elle est corrigée à la main et peut régresser silencieusement.
  - ajouter le dépôt à `tools/seo-guard/targets.json`, puis `cd tools/seo-guard && node sync.mjs --only candc` (copie versionnée + empreinte vérifiée à chaque exécution) ;
  - créer `scripts/seo-audit.config.mjs` : `dist` (adapter : racine, `_site` ou `public` ; exclure les dossiers d'assets), `site`, `sitemaps`, `robots`, `routeBaseline`, `report` ;
  - générer le manifeste de routes (`npm run seo:manifest`) et brancher `seo:audit` dans le build et la CI.
  - Doctrine : `cedric-foundation/3 CAPITALISATION-CONNAISSANCES/Architecture SEO des sites web.md` §7bis.
