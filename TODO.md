# TODO — candc

Backlog non bloquant. Les garde-fous SEO déjà en place sont décrits dans `README.md` et dans le vault.

## SEO — meta robots et Aperçus IA (2026-12-05)

- [x] **Balise meta robots** alignée sur `index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1` (`src/_includes/base.njk`), variantes `noindex` conservées.
- [x] **`seo-guard` vendé dans `scripts/`** (v1.1.1) et branché sur le build : `npm run build` = build Eleventy + audit bloquant (`seo:audit`, `seo:manifest`, `seo:smoke`).
  - config : `scripts/seo-audit.config.mjs` — site multi-langues, `requireXDefault: true`, `excludePrefixes: ['/.well-known/']` (fichiers d'agent, pas des pages HTML indexables).
  - la page racine `/` (bascule client vers `/fr/`) est passée en `noindex, follow` et les fichiers `.well-known/` sont exclus du sitemap : ils y figuraient alors qu'ils ne sont ni canoniques ni balisés.
- [ ] **12 avertissements d'audit à traiter** (non bloquants) : liens internes vers `/xx/legal/` qui répond en redirection (`linkToRedirect`) et routes masquées par les règles génériques `_redirects` (`redirectShadowsPage`).
