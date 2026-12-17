#!/usr/bin/env node
// >>> seo-guard:vendor v1.2.0 sha256:1e7493e24dd6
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
 * manifest : empreintes du HTML final des seules pages du sitemap.
 * publish : vérifie la version en ligne, le sitemap et la clé puis compare au
 * dernier état accepté. --static lit directement les pages des tout petits sites.
 * Les erreurs sont remontées au workflow. --dry-run ne modifie pas cet état.
 *
 * Mode historique par dates (snapshot + submit) :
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
 * En mode historique seulement, n’échoue jamais un déploiement : toute erreur réseau ou de protocole est un
 * avertissement (`::warning::`) et le code de sortie reste 0, sauf erreur de
 * configuration (clé absente, fichier de clé absent du build).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const ENDPOINT = "https://api.indexnow.org/indexnow";
export const MAX_URLS = 10000;
const KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;

/** `<url><loc>…</loc><lastmod>…</lastmod></url>` → Map(url → lastmod|''). */
export function parseUrlset(xml) {
  const entries = new Map();
  for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const block = match[1];
    const loc = block.match(/<loc>\s*([^<]+?)\s*<\/loc>/i)?.[1]?.trim();
    if (!loc) continue;
    const lastmod =
      block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/i)?.[1]?.trim() ?? "";
    entries.set(decodeEntities(loc), lastmod);
  }
  return entries;
}

/** Sitemaps enfants d'un `<sitemapindex>` (liste vide pour un `<urlset>`). */
export function parseIndex(xml) {
  if (!/<sitemapindex\b/i.test(xml)) return [];
  return [...xml.matchAll(/<sitemap>[\s\S]*?<loc>\s*([^<]+?)\s*<\/loc>/gi)].map(
    (m) => decodeEntities(m[1].trim()),
  );
}

function decodeEntities(value) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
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
      headers: {
        "user-agent": "SeoGuard-IndexNow/1.0",
        "cache-control": "no-cache",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

// Le HTML publié prime sur les dates des fichiers de deux compilations indépendantes.
const MANIFEST = "indexnow-content.json";
const sha = (text) => createHash("sha256").update(text).digest("hex");

export function fingerprint(html) {
  // Exclure les scripts d’interface, les commentaires et les empreintes de compilation.
  const main =
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ??
    html;
  const head =
    html.match(
      /<title\b[^>]*>[\s\S]*?<\/title>|<meta\b[^>]*(?:description|og:)[^>]*>/gi,
    ) ?? [];
  const content = main
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/\sdata-astro-cid-[\w-]+(?:="")?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return sha([...head, content].join("\n"));
}

export function buildContent(dist, urls) {
  const pages = new Map();
  for (const url of urls) {
    const name = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, "");
    if (name.split(/[\\/]/).includes(".."))
      throw new Error("Chemin invalide : " + url);
    const file = [
      join(dist, name, "index.html"),
      join(dist, name + ".html"),
      join(dist, name),
    ].find((path) => existsSync(path) && statSync(path).isFile());
    if (!file) throw new Error("Page absente : " + url);
    pages.set(url, fingerprint(readFileSync(file, "utf8")));
  }
  if (!pages.size) throw new Error("Sitemap vide");
  return pages;
}

export function checkedPages(data, site) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Manifeste invalide");
  const pages = new Map(Object.entries(data));
  if (!pages.size) throw new Error("Manifeste vide");
  for (const [url, hash] of pages) {
    if (new URL(url).origin !== site.origin || !/^[a-f0-9]{64}$/.test(hash))
      throw new Error("Entrée invalide : " + url);
  }
  return pages;
}

function revision() {
  const id =
    process.env.CF_PAGES_COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return sha(id);
}

async function deployed(site, sitemaps, expected, isStatic) {
  const live = await collect(sitemaps, fetchText, site.host);
  if (
    !live ||
    live.size !== expected.size ||
    [...expected.keys()].some((url) => !live.has(url))
  )
    return null;
  if (isStatic) {
    const pages = new Map();
    for (const url of live.keys()) {
      const html = await fetchText(url);
      if (!html || fingerprint(html) !== expected.get(url)) return null;
      pages.set(url, expected.get(url));
    }
    return pages;
  }
  const raw = await fetchText(new URL("/" + MANIFEST, site).href);
  if (!raw || !raw.trim().startsWith("{")) return null;
  const manifest = JSON.parse(raw);
  if (manifest.revision !== revision()) return null;
  const pages = checkedPages(manifest.pages, site);
  if (
    pages.size !== live.size ||
    [...live.keys()].some((url) => !pages.has(url))
  )
    return null;
  return pages;
}

export async function sendVerified(site, key, urls, request = fetch) {
  for (let i = 0; i < urls.length; i += MAX_URLS) {
    const batch = urls.slice(i, i + MAX_URLS);
    const body = payload({ site: site.href, key, urls: batch });
    const response = await request(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (![200, 202].includes(response.status))
      throw new Error("IndexNow HTTP " + response.status);
    console.log(
      "IndexNow HTTP " +
        response.status +
        " — " +
        batch.length +
        " URL — SHA256 " +
        sha(JSON.stringify([...batch].sort())),
    );
    if (response.status === 202)
      console.warn("Vérification de clé en attente.");
  }
}

async function publish({ site, key, sitemaps, built, dist, args }) {
  const isStatic = args.includes("--static");
  const expected = isStatic ? buildContent(dist, built.keys()) : built;
  const state = getArg(args, "--state", ".indexnow-accepted.json");
  const deadline = Date.now() + Number(getArg(args, "--wait", "360")) * 1000;
  let pages;
  while (!(pages = await deployed(site, sitemaps, expected, isStatic))) {
    if (Date.now() >= deadline)
      throw new Error("Version publique ou sitemap non conforme au build");
    await new Promise((done) => setTimeout(done, 10000));
  }
  const previous = existsSync(state)
    ? checkedPages(JSON.parse(readFileSync(state, "utf8")), site)
    : new Map();
  const urls = args.includes("--all")
    ? [...pages.keys()]
    : diff(previous, pages);
  console.log(
    "IndexNow : " +
      pages.size +
      " URL en ligne, " +
      urls.length +
      " à signaler.",
  );
  if (args.includes("--dry-run")) return;
  if ((await fetchText(new URL("/" + key + ".txt", site).href))?.trim() !== key)
    throw new Error("Clé publique non vérifiée");
  await sendVerified(site, key, urls);
  writeFileSync(state, JSON.stringify(Object.fromEntries(pages)));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const root = process.cwd();
  const configPath = resolve(
    root,
    getArg(args, "--config", "scripts/seo-audit.config.mjs"),
  );
  const { default: config } = await import(pathToFileURL(configPath).href);
  const site = new URL(config.site);
  const key = config.indexnow?.key ?? "";
  const dist = join(root, config.dist);
  const sitemaps = config.sitemaps.map((name) => new URL(name, site).href);
  const beforePath = getArg(
    args,
    command === "snapshot" ? "--out" : "--before",
    ".indexnow-before.json",
  );
  const dryRun = args.includes("--dry-run");

  if (!KEY_PATTERN.test(key)) {
    console.error(
      "❌ indexnow.key absente ou invalide dans scripts/seo-audit.config.mjs.",
    );
    process.exit(1);
  }

  if (command === "snapshot") {
    const live = await collect(sitemaps, fetchText, site.host);
    if (live === null) {
      warn(
        `sitemap en ligne illisible (${sitemaps[0]}) : aucun instantané, rien ne sera soumis.`,
      );
      return;
    }
    writeFileSync(
      beforePath,
      `${JSON.stringify(Object.fromEntries(live), null, 2)}\n`,
    );
    console.log(
      `📸 Instantané du sitemap en ligne : ${live.size} URL → ${beforePath}`,
    );
    return;
  }

  if (command === "check") {
    const served = await fetchText(new URL(`/${key}.txt`, site).href);
    if (served?.trim() === key)
      console.log("✅ Clé IndexNow servie en production.");
    else warn(`clé non servie sur ${new URL(`/${key}.txt`, site).href}`);
    return;
  }

  if (!["submit", "manifest", "publish"].includes(command)) {
    console.error(
      "Usage : indexnow.mjs manifest | publish [--static] [--all] [--dry-run] | snapshot | submit [--all] | check",
    );
    process.exit(1);
  }

  if (!existsSync(join(dist, `${key}.txt`))) {
    console.error(
      `❌ Fichier de clé absent du build : ${config.dist}/${key}.txt`,
    );
    process.exit(1);
  }

  const readLocal = async (url) => {
    const path = join(dist, new URL(url).pathname.replace(/^\//, ""));
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const built = await collect(sitemaps, readLocal, site.host);
  if (built === null) {
    console.error(`❌ Sitemap du build introuvable dans ${config.dist}.`);
    process.exit(1);
  }

  if (command === "manifest") {
    const pages = Object.fromEntries(buildContent(dist, built.keys()));
    writeFileSync(
      join(dist, MANIFEST),
      JSON.stringify({ revision: revision(), pages }),
    );
    console.log("IndexNow : empreintes de " + built.size + " pages.");
    return;
  }
  if (command === "publish")
    return publish({ site, key, sitemaps, built, dist, args });

  let urls;
  if (args.includes("--all")) {
    urls = [...built.keys()];
  } else {
    if (!existsSync(beforePath)) {
      warn(
        `pas d'instantané (${beforePath}) : rien soumis. Utiliser --all pour une soumission complète.`,
      );
      return;
    }
    const before = new Map(
      Object.entries(JSON.parse(readFileSync(beforePath, "utf8"))),
    );
    urls = diff(before, built);
    if (urls.length === 0) {
      console.log(
        "ℹ️  Aucune URL modifiée (lastmod inchangés) : rien à soumettre.",
      );
      return;
    }
    // Attendre que la production serve ce build, sinon Bing recrawlerait l'ancienne version.
    const waitSeconds = Number(getArg(args, "--wait", "600"));
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const live = await collect(sitemaps, fetchText, site.host);
      if (live && sameEntries(live, built)) break;
      if (Date.now() > deadline) {
        warn(
          `la production ne sert pas encore ce sitemap après ${waitSeconds}s : rien soumis.`,
        );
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
    const body = payload({
      site: site.href,
      key,
      urls: urls.slice(start, start + MAX_URLS),
    });
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      // 200 = reçu, 202 = reçu, clé en cours de validation.
      if (response.status === 200 || response.status === 202) {
        console.log(`✅ IndexNow : lot accepté (HTTP ${response.status}).`);
      } else {
        warn(
          `réponse HTTP ${response.status} (403 = clé non servie, 422 = URL hors hôte, 429 = trop de requêtes).`,
        );
      }
    } catch (error) {
      warn(`envoi impossible : ${error.message}`);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
