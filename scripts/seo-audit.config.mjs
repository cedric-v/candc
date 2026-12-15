/** Configuration de l'audit SEO statique (voir scripts/seo-audit.mjs). */
export default {
  dist: '_site',
  site: 'https://candc.ch',
  sitemaps: ['sitemap.xml'],
  robots: 'robots.txt',
  // `_redirects` est produit par le build (pas de dossier `public/`).
  redirects: '_site/_redirects',
  routeBaseline: 'scripts/seo-routes.json',
  excludeRoutes: [],
  // Fichiers d'agent (.well-known/agent-skills/*) : lisibles par les agents, pas
  // des pages HTML indexables (pas de canonical, pas d'OG).
  excludePrefixes: ['/.well-known/'],
  requireOpenGraph: true,
  requireXDefault: true,
  skipInternalLinks: false,
  /**
   * Gravité des contrôles réglables (voir tools/seo-guard) : `fail`, `warn` ou
   * `off`. Les défauts bloquants sont les doublons de titre/description, les H1
   * multiples et une balise meta robots restrictive.
   */
  severity: {},
  /**
   * Vérifie que la copie vendue de seo-guard n'a pas été éditée localement.
   * `fail` = garde-fou ; `off` pour un dépôt qui assume un fork.
   */
  vendorGuard: 'fail',
  /** IndexNow (scripts/indexnow.mjs) : clé publique, servie à la racine du site. */
  indexnow: { key: 'cf4675b822800028340dc6796016acb4' },
  report: 'seo-report.json',
};
