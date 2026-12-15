#!/usr/bin/env node
// >>> seo-guard:vendor v1.2.0 sha256:9e8387a52ce8
// Source de vérité : tools/seo-guard/indexnow.mjs — cette copie est générée.
// Ne pas éditer ici : corriger l'amont puis resynchroniser (`npm run sync`).
// <<< seo-guard:vendor
/**
 * IndexNow : signale à Bing (et aux moteurs du protocole : Yandex, Seznam,
 * Naver…) les seules URL réellement modifiées par un déploiement.
 *
 * Bing alimente Copilot et une partie des réponses IA : une page absente de son
 * index ne peut pas y être citée. Google n'utilise pas IndexNow (il reste piloté
 * par le sitemap et Search Console).
 *
 * Principe, sans état ni secret :
 *   1. `snapshot` AVANT le déploiement : lit le sitemap en ligne (version
 *      précédente) et l'enregistre.
 *   2. `submit` APRÈS le déploiement : attend que le sitemap en ligne soit celui
 *      du build, puis envoie la différence (URL nouvelles, `lastmod` changé,
 *      URL retirées). `lastmod` = date de contenu (sitemap-sync), donc un
 *      redéploiement sans changement de contenu n'envoie rien.
 *
 * La clé n'est pas un secret : elle est publiée à la racine du site
 * (`/<clé>.txt`, contenu = la clé) et déclarée dans la config du dépôt :
 *
 *   // scripts/seo-audit.config.mjs
 *   indexnow: { key: '0123…' },   // 8 à 128 caractères [a-zA-Z0-9-]
 *
 * Usage :
 *   node scripts/indexnow.mjs snapshot [--out .indexnow-before.json]
 *   node scripts/indexnow.mjs submit   [--before .indexnow-before.json]
 *                                      [--wait 600] [--dry-run]
 *   node scripts/indexnow.mjs submit --all [--dry-run]   # soumission initiale
 *   node scripts/indexnow.mjs check     # la clé est-elle servie en production ?
 *
 * N'échoue jamais un déploiement : toute erreur réseau ou de protocole est un
 * avertissement (`::warning::`) et le code de sortie reste 0, sauf erreur de
 * configuration (clé absente, fichier de clé absent du build).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ENDPOINT = 'https://api.indexnow.org/indexnow';
export const MAX_URLS = 10000;
const KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;

/** `<url><loc>…</loc><lastmod>…</lastmod></url>` → Map(url → lastmod|''). */
export function parseUrlset(xml) {
  const entries = new Map();
  for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const block = match[1];
    const loc = block.match(/<loc>\s*([^<]+?)\s*<\/loc>/i)?.[1]?.trim();
    if (!loc) continue;
    const lastmod = block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/i)?.[1]?.trim() ?? '';
    entries.set(decodeEntities(loc), lastmod);
  }
  return entries;
}

/** Sitemaps enfants d'un `<sitemapindex>` (liste vide pour un `<urlset>`). */
export function parseIndex(xml) {
  if (!/<sitemapindex\b/i.test(xml)) return [];
  return [...xml.matchAll(/<sitemap>[\s\S]*?<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) =>
    decodeEntities(m[1].trim()),
  );
}

function decodeEntities(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Lit un sitemap (index compris) via `read(url) → xml|null`.
 * Ne garde que les URL de l'hôte du site (un sitemap d'alias est ignoré).
 */
export async function collect(rootUrls, read, host) {
  const entries = new Map();
  const seen = new Set();
  const queue = [...rootUrls];
  while (queue.length > 0) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    const xml = await read(url);
    if (xml === null) return null;
    const children = parseIndex(xml);
    if (children.length > 0) {
      queue.push(...children);
      continue;
    }
    for (const [loc, lastmod] of parseUrlset(xml)) {
      if (new URL(loc).host === host) entries.set(loc, lastmod);
    }
  }
  return entries;
}

/** URL à signaler : nouvelles, `lastmod` modifié, ou retirées du sitemap. */
export function diff(before, after) {
  const changed = [];
  for (const [url, lastmod] of after) {
    if (!before.has(url) || before.get(url) !== lastmod) changed.push(url);
  }
  for (const url of before.keys()) {
    if (!after.has(url)) changed.push(url);
  }
  return changed;
}

export function sameEntries(a, b) {
  if (a.size !== b.size) return false;
  for (const [url, lastmod] of a) if (b.get(url) !== lastmod) return false;
  return true;
}

/** Corps JSON du protocole IndexNow (lot ≤ 10 000 URL). */
export function payload({ site, key, urls }) {
  const base = new URL(site);
  return {
    host: base.host,
    key,
    keyLocation: new URL(`/${key}.txt`, base).href,
    urlList: urls,
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────

function warn(message) {
  console.log(`::warning title=IndexNow::${message}`);
}

function getArg(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

async function fetchText(url) {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': 'SeoGuard-IndexNow/1.0', 'cache-control': 'no-cache' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const root = process.cwd();
  const configPath = resolve(root, getArg(args, '--config', 'scripts/seo-audit.config.mjs'));
  const { default: config } = await import(pathToFileURL(configPath).href);
  const site = new URL(config.site);
  const key = config.indexnow?.key ?? '';
  const dist = join(root, config.dist);
  const sitemaps = config.sitemaps.map((name) => new URL(name, site).href);
  const beforePath = getArg(args, command === 'snapshot' ? '--out' : '--before', '.indexnow-before.json');
  const dryRun = args.includes('--dry-run');

  if (!KEY_PATTERN.test(key)) {
    console.error('❌ indexnow.key absente ou invalide dans scripts/seo-audit.config.mjs.');
    process.exit(1);
  }

  if (command === 'snapshot') {
    const live = await collect(sitemaps, fetchText, site.host);
    if (live === null) {
      warn(`sitemap en ligne illisible (${sitemaps[0]}) : aucun instantané, rien ne sera soumis.`);
      return;
    }
    writeFileSync(beforePath, `${JSON.stringify(Object.fromEntries(live), null, 2)}\n`);
    console.log(`📸 Instantané du sitemap en ligne : ${live.size} URL → ${beforePath}`);
    return;
  }

  if (command === 'check') {
    const served = await fetchText(new URL(`/${key}.txt`, site).href);
    if (served?.trim() === key) console.log('✅ Clé IndexNow servie en production.');
    else warn(`clé non servie sur ${new URL(`/${key}.txt`, site).href}`);
    return;
  }

  if (command !== 'submit') {
    console.error('Usage : indexnow.mjs snapshot | submit [--all] [--dry-run] | check');
    process.exit(1);
  }

  if (!existsSync(join(dist, `${key}.txt`))) {
    console.error(`❌ Fichier de clé absent du build : ${config.dist}/${key}.txt`);
    process.exit(1);
  }

  const readLocal = async (url) => {
    const path = join(dist, new URL(url).pathname.replace(/^\//, ''));
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  };
  const built = await collect(sitemaps, readLocal, site.host);
  if (built === null) {
    console.error(`❌ Sitemap du build introuvable dans ${config.dist}.`);
    process.exit(1);
  }

  let urls;
  if (args.includes('--all')) {
    urls = [...built.keys()];
  } else {
    if (!existsSync(beforePath)) {
      warn(`pas d'instantané (${beforePath}) : rien soumis. Utiliser --all pour une soumission complète.`);
      return;
    }
    const before = new Map(Object.entries(JSON.parse(readFileSync(beforePath, 'utf8'))));
    urls = diff(before, built);
    if (urls.length === 0) {
      console.log('ℹ️  Aucune URL modifiée (lastmod inchangés) : rien à soumettre.');
      return;
    }
    // Attendre que la production serve ce build, sinon Bing recrawlerait l'ancienne version.
    const waitSeconds = Number(getArg(args, '--wait', '600'));
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const live = await collect(sitemaps, fetchText, site.host);
      if (live && sameEntries(live, built)) break;
      if (Date.now() > deadline) {
        warn(`la production ne sert pas encore ce sitemap après ${waitSeconds}s : rien soumis.`);
        return;
      }
      await new Promise((done) => setTimeout(done, 15000));
    }
  }

  console.log(`🔔 ${urls.length} URL à signaler :`);
  for (const url of urls.slice(0, 50)) console.log(`   ${url}`);
  if (urls.length > 50) console.log(`   … et ${urls.length - 50} autres`);
  if (dryRun) return;

  for (let start = 0; start < urls.length; start += MAX_URLS) {
    const body = payload({ site: site.href, key, urls: urls.slice(start, start + MAX_URLS) });
    try {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      // 200 = reçu, 202 = reçu, clé en cours de validation.
      if (response.status === 200 || response.status === 202) {
        console.log(`✅ IndexNow : lot accepté (HTTP ${response.status}).`);
      } else {
        warn(`réponse HTTP ${response.status} (403 = clé non servie, 422 = URL hors hôte, 429 = trop de requêtes).`);
      }
    } catch (error) {
      warn(`envoi impossible : ${error.message}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
