const { gitLastmod } = require('./scripts/sitemap-lastmod.mjs');
// eleventy.config.js
const i18n = require("eleventy-plugin-i18n");
const Image = require("@11ty/eleventy-img").default;
const fs = require("fs");
const path = require("path");
const { icon } = require("./scripts/icons.cjs");
require("dotenv").config();

const PATH_PREFIX = process.env.ELEVENTY_ENV === 'prod' ? "" : "";
// ID de mesure GA4 injecté au build via la variable d'environnement
// `GA_MEASUREMENT_ID` (réglages Cloudflare Pages Production + Preview, ou
// `.env` local gitignoré). Le dépôt public ne contient jamais l'ID réel :
// valeur placeholder en repli si la variable n'est pas définie.
const GA_MEASUREMENT_ID = process.env.GA_MEASUREMENT_ID || "G-XXXXXXXXXX";

// Site key Cloudflare Turnstile pour le formulaire de contact, injectée au
// build via `TURNSTILE_SITE_KEY` (variable build publique). Le secret
// correspondant (TURNSTILE_SECRET_KEY) est un secret Pages functions : tant que
// l'un des deux manque, la vérification Turnstile reste simplement inactive.
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || "";

module.exports = function (eleventyConfig) {
  eleventyConfig.addFilter("gitLastmod", gitLastmod);
  eleventyConfig.addPassthroughCopy({ "src/llms.txt": "llms.txt" });
  // Clé IndexNow (scripts/indexnow.mjs) : publique, servie à la racine.
  eleventyConfig.addPassthroughCopy({ "src/cf4675b822800028340dc6796016acb4.txt": "cf4675b822800028340dc6796016acb4.txt" });
  eleventyConfig.addPassthroughCopy({ "src/.well-known": ".well-known" });

  // 0. Variables de build exposées aux templates (voir .env.example)
  eleventyConfig.addGlobalData("gaMeasurementId", GA_MEASUREMENT_ID);
  eleventyConfig.addGlobalData("turnstileSiteKey", TURNSTILE_SITE_KEY);

  // 1. Gestion des Images avec eleventy-img (AVIF/WebP/JPEG responsives)
  eleventyConfig.addShortcode("image", async function (src, alt, cls = "", loading = "lazy", sizes = "100vw", fetchpriority = "", width = "", height = "") {
    if (!src) return '';

    const cleanSrc = src.startsWith('/') ? src.slice(1) : src;
    const fullSrc = path.join(__dirname, 'src', cleanSrc);

    if (!fs.existsSync(fullSrc)) {
      console.warn(`Image not found: ${fullSrc}`);
      return `<img src="/${cleanSrc}" alt="${alt}" class="${cls}" ${loading ? `loading="${loading}"` : ''} ${fetchpriority ? `fetchpriority="${fetchpriority}"` : ''} ${width ? `width="${width}"` : ''} ${height ? `height="${height}"` : ''}>`;
    }

    try {
      const metadata = await Image(fullSrc, {
        widths: [150, 300, 600, 900, 1200],
        formats: ["avif", "webp", "jpeg"],
        formatOptions: {
          avif: { quality: 55, effort: 5 },
          webp: { quality: 80 },
          jpeg: { quality: 80, mozjpeg: true, progressive: true }
        },
        outputDir: path.join(__dirname, "_site", path.dirname(cleanSrc)),
        urlPath: `/${path.dirname(cleanSrc)}/`,
      });

      let imageAttributes = {
        alt,
        sizes,
        loading,
        decoding: "async",
        class: cls,
      };

      if (fetchpriority) imageAttributes.fetchpriority = fetchpriority;
      if (width) imageAttributes.width = width;
      if (height) imageAttributes.height = height;

      return Image.generateHTML(metadata, imageAttributes);
    } catch (error) {
      console.error(`Error processing image ${src}:`, error);
      return `<img src="/${cleanSrc}" alt="${alt}" class="${cls}" ${loading ? `loading="${loading}"` : ''} ${fetchpriority ? `fetchpriority="${fetchpriority}"` : ''} ${width ? `width="${width}"` : ''} ${height ? `height="${height}"` : ''}>`;
    }
  });

  // 2. Configuration i18n
  eleventyConfig.addPlugin(i18n, {
    translations: {},
    defaultLanguage: "fr"
  });

  // 3. Filtres de date
  eleventyConfig.addFilter("date", function (value, format, locale) {
    const date = value === "now" || !value ? new Date() : new Date(value);
    if (format === "yyyy") {
      return date.getFullYear().toString();
    }
    return date.toISOString();
  });

  // 4. Filtre pour tronquer le texte
  eleventyConfig.addFilter("truncate", function (str, length) {
    if (!str || str.length <= length) return str;
    return str.substring(0, length).trim() + '...';
  });

  // 5. Filtre pour ajouter le pathPrefix
  eleventyConfig.addFilter("relativeUrl", function (url) {
    const cleanUrl = url.startsWith('/') ? url : '/' + url;
    if (PATH_PREFIX && PATH_PREFIX !== '') {
      const prefix = PATH_PREFIX.endsWith('/') ? PATH_PREFIX.slice(0, -1) : PATH_PREFIX;
      return prefix + cleanUrl;
    }
    return cleanUrl;
  });

  // 6. Filtre pour normaliser les URLs canoniques
  eleventyConfig.addFilter("canonicalUrl", function (url) {
    if (!url) return '/';
    let cleanUrl = url.startsWith('/') ? url : '/' + url;
    cleanUrl = cleanUrl.replace(/\/index\.html$/, '/');
    if (cleanUrl !== '/' && !cleanUrl.match(/\.[a-z0-9]+$/i) && !cleanUrl.endsWith('/')) {
      cleanUrl = cleanUrl + '/';
    }
    return cleanUrl;
  });

  // 7. Filtre pour construire l'URL complète de l'image OG
  eleventyConfig.addFilter("buildOgImageUrl", function (imagePath) {
    if (!imagePath) imagePath = 'assets/img/og-studio.jpg';
    if (imagePath.startsWith('http')) return imagePath;
    if (imagePath.startsWith('/')) return 'https://candc.ch' + imagePath;
    return 'https://candc.ch/' + imagePath;
  });

  // 8. Shortcode pour générer les schémas Schema.org en JSON-LD spécifiques à chaque page
  // Icônes fines au trait (Lucide) en SVG inline, à la place des emojis.
  eleventyConfig.addShortcode("icon", icon);

  eleventyConfig.addShortcode("schemaOrg", function (page, locale, explicitTitle, explicitDescription) {
    const baseUrl = 'https://candc.ch';
    const schemas = [];
    const pageTitle = explicitTitle || page?.data?.title || page?.title || '';
    const pageDescription = explicitDescription || page?.data?.description || page?.description || '';

    // Charger les traductions
    let translations = {};
    try {
      const translationsPath = path.join(__dirname, 'src', '_data', 'translations.json');
      if (fs.existsSync(translationsPath)) {
        translations = JSON.parse(fs.readFileSync(translationsPath, 'utf8'));
      }
    } catch (e) {
      console.error('Error loading translations:', e);
    }

    // Nombre d'avis studio réellement affichés (src/_data/testimonials.json),
    // pour que `aggregateRating.reviewCount` ne dérive jamais du contenu.
    let studioReviewCount = 0;
    try {
      const testimonialsPath = path.join(__dirname, 'src', '_data', 'testimonials.json');
      if (fs.existsSync(testimonialsPath)) {
        const testimonialsData = JSON.parse(fs.readFileSync(testimonialsPath, 'utf8'));
        const studioTestimonials = testimonialsData.studio || {};
        studioReviewCount = (studioTestimonials[locale] || studioTestimonials.fr || []).length;
      }
    } catch (e) {
      console.error('Error loading testimonials:', e);
    }

    const t = translations[locale] || translations['fr'] || {};

    // Déterminer le type de page basé sur l'URL
    const url = page.url || '/';
    const isBookingPage = url.includes('/booking/');
    let pageType = 'WebPage';

    if (url.includes('/eco-studio/')) {
      pageType = 'LodgingBusiness';
    } else if (url.includes('/parking/')) {
      pageType = 'AutomotiveBusiness';
    } else if (url.includes('/contact/')) {
      pageType = 'ContactPage';
    } else if (url.includes('/about/')) {
      pageType = 'AboutPage';
    } else if (url.includes('/location/')) {
      pageType = 'Place';
    } else if (url === '/' || url.includes('/index')) {
      pageType = 'WebPage';
    }

    // Base Organization/LocalBusiness schema (présent sur toutes les pages)
    const organization = {
      "@context": "https://schema.org",
      "@type": "LocalBusiness",
      "@id": `${baseUrl}#organization`,
      "name": t.businessName || "C & C",
      "url": baseUrl,
      "logo": `${baseUrl}/assets/img/logo-cc.jpg`,
      "description": t.businessDescription || "Eco Studio et Parking à La Sonnaz, Fribourg",
      "address": {
        "@type": "PostalAddress",
        "addressCountry": "CH",
        "addressLocality": "La Sonnaz",
        "addressRegion": "Fribourg",
        "postalCode": "1782",
        "streetAddress": "Impasse de la Pommeraie 5"
      },
      "geo": {
        "@type": "GeoCoordinates",
        "latitude": "46.8250",
        "longitude": "7.1030"
      },
      "contactPoint": {
        "@type": "ContactPoint",
        "contactType": "Customer Service",
        "telephone": "+41766738311",
        "availableLanguage": ["French", "English", "German", "Spanish", "Portuguese", "Italian", "Dutch"]
      },
      "areaServed": {
        "@type": "City",
        "name": "Fribourg"
      },
      "priceRange": "CHF 22-160",
      "sameAs": [
        "https://www.booking.com/hotel/ch/cedric-studio.fr.html",
        "https://fr.airbnb.ch/rooms/4116019"
      ]
    };
    schemas.push(organization);

    // Schéma spécifique selon le type de page
    if (pageType === 'LodgingBusiness') {
      // Page Eco Studio
      const lodgingBusiness = {
        "@context": "https://schema.org",
        "@type": "LodgingBusiness",
        "name": t.studio?.title || "Eco Studio",
        "description": isBookingPage
          ? (pageDescription || t.studio?.description || "Studio meublé éco-responsable en campagne")
          : (t.studio?.description || "Studio meublé éco-responsable en campagne"),
        "url": baseUrl + url,
        "mainEntityOfPage": baseUrl + url,
        "address": {
          "@type": "PostalAddress",
          "addressCountry": "CH",
          "addressLocality": "La Sonnaz",
          "addressRegion": "Fribourg",
          "postalCode": "1782",
          "streetAddress": "Impasse de la Pommeraie 5"
        },
        "geo": {
          "@type": "GeoCoordinates",
          "latitude": "46.8250",
          "longitude": "7.1030"
        },
        "telephone": "+41766738311",
        "priceRange": "CHF 120-160",
        "amenityFeature": [
          {
            "@type": "LocationFeatureSpecification",
            "name": "WiFi",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Parking",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Private terrace",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Kitchen",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Self check-in",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Eco-friendly",
            "value": true
          }
        ],
        "aggregateRating": {
          "@type": "AggregateRating",
          "ratingValue": "4.91",
          "reviewCount": String(studioReviewCount || 0)
        }
      };
      if (isBookingPage) {
        lodgingBusiness.potentialAction = {
          "@type": "ReserveAction",
          "target": baseUrl + url,
          "name": pageTitle || "Book the eco studio directly"
        };
      }
      // Hors reservation, la page eco-studio porte deja son propre JSON-LD
      // (avis, tarifs, telephone) : ne pas dupliquer l'entite.
      if (isBookingPage) schemas.push(lodgingBusiness);

    } else if (pageType === 'AutomotiveBusiness') {
      // Page Parking
      const automotiveBusiness = {
        "@context": "https://schema.org",
        "@type": "AutomotiveBusiness",
        "name": t.parking?.title || "Parking sécurisé",
        "description": isBookingPage
          ? (pageDescription || t.parking?.description || "Place de stationnement pour camping-car près de Fribourg")
          : (t.parking?.description || "Place de stationnement pour camping-car près de Fribourg"),
        "url": baseUrl + url,
        "mainEntityOfPage": baseUrl + url,
        "address": {
          "@type": "PostalAddress",
          "addressCountry": "CH",
          "addressLocality": "La Sonnaz",
          "addressRegion": "Fribourg",
          "postalCode": "1782",
          "streetAddress": "Impasse de la Pommeraie 5"
        },
        "geo": {
          "@type": "GeoCoordinates",
          "latitude": "46.8250",
          "longitude": "7.1030"
        },
        "amenityFeature": [
          {
            "@type": "LocationFeatureSpecification",
            "name": "Electrical outlet",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "WiFi",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Drinking water",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Waste management",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "Private terrace",
            "value": true
          },
          {
            "@type": "LocationFeatureSpecification",
            "name": "RV friendly",
            "value": true
          }
        ]
      };
      if (isBookingPage) {
        automotiveBusiness.potentialAction = {
          "@type": "ReserveAction",
          "target": baseUrl + url,
          "name": pageTitle || "Book the parking space directly"
        };
      }
      if (isBookingPage) schemas.push(automotiveBusiness);

    } else if (pageType === 'Place') {
      // Page Location
      const place = {
        "@context": "https://schema.org",
        "@type": "Place",
        "name": "C&C Eco Studio Location",
        "description": "Emplacement stratégique près de Fribourg, Suisse - Accès facile aux villes suisses",
        "address": {
          "@type": "PostalAddress",
          "addressCountry": "CH",
          "addressLocality": "La Sonnaz",
          "addressRegion": "Fribourg",
          "postalCode": "1782",
          "streetAddress": "Impasse de la Pommeraie 5"
        },
        "geo": {
          "@type": "GeoCoordinates",
          "latitude": "46.8250",
          "longitude": "7.1030"
        },
        "hasMap": "https://www.google.com/maps/search/?api=1&query=C%26C+Eco+Studio+La+Sonnoz"
      };
      schemas.push(place);

    } else if (pageType === 'ContactPage') {
      // Page Contact
      const contactPage = {
        "@context": "https://schema.org",
        "@type": "ContactPage",
        "name": t.contact || "Contact",
        "description": "Contactez C&C Eco Studio pour vos réservations",
        "url": baseUrl + url,
        "mainEntity": {
          "@type": "Organization",
          "@id": `${baseUrl}#organization`
        }
      };
      schemas.push(contactPage);

    } else if (pageType === 'AboutPage') {
      // Page About
      const aboutPage = {
        "@context": "https://schema.org",
        "@type": "AboutPage",
        "name": t.about?.title || "Qui sommes-nous",
        "description": "Découvrez l'histoire de C&C Eco Studio - Céline et Cédric",
        "url": baseUrl + url,
        "mainEntity": {
          "@type": "Organization",
          "@id": `${baseUrl}#organization`
        }
      };
      schemas.push(aboutPage);

    } else {
      // Page d'accueil ou autres pages WebPage
      const webPage = {
        "@context": "https://schema.org",
        "@type": "WebPage",
        "name": page.title || t.siteName,
        "description": page.description || t.siteDescription,
        "url": baseUrl + url,
        "isPartOf": {
          "@type": "WebSite",
          "name": t.siteName,
          "url": baseUrl
        },
        "about": {
          "@type": "Organization",
          "@id": `${baseUrl}#organization`
        }
      };
      schemas.push(webPage);
    }

    // BreadcrumbList pour toutes les pages sauf l'accueil (racine et accueil localisé)
    if (url !== '/' && url !== `/${locale}/` && !url.includes('/index')) {
      const breadcrumbList = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
          {
            "@type": "ListItem",
            "position": 1,
            "name": t.home || "Accueil",
            "item": baseUrl + '/' + locale + '/'
          }
        ]
      };

      // Ajouter l'élément actuel selon la page
      if (url.includes('/eco-studio/')) {
        breadcrumbList.itemListElement.push({
          "@type": "ListItem",
          "position": 2,
          "name": t.ecoStudio || "Eco Studio",
          "item": baseUrl + (url.includes('/booking/') ? url.replace('/booking/', '/') : url)
        });
        if (url.includes('/booking/')) {
          breadcrumbList.itemListElement.push({
            "@type": "ListItem",
            "position": 3,
            "name": pageTitle || "Booking",
            "item": baseUrl + url
          });
        }
      } else if (url.includes('/parking/')) {
        breadcrumbList.itemListElement.push({
          "@type": "ListItem",
          "position": 2,
          "name": t.menuParking || "Parking",
          "item": baseUrl + (url.includes('/booking/') ? url.replace('/booking/', '/') : url)
        });
        if (url.includes('/booking/')) {
          breadcrumbList.itemListElement.push({
            "@type": "ListItem",
            "position": 3,
            "name": pageTitle || "Booking",
            "item": baseUrl + url
          });
        }
      } else if (url.includes('/location/')) {
        breadcrumbList.itemListElement.push({
          "@type": "ListItem",
          "position": 2,
          "name": t.location || "Emplacement",
          "item": baseUrl + url
        });
      } else if (url.includes('/contact/')) {
        breadcrumbList.itemListElement.push({
          "@type": "ListItem",
          "position": 2,
          "name": t.contact || "Contact",
          "item": baseUrl + url
        });
      } else if (url.includes('/about/')) {
        breadcrumbList.itemListElement.push({
          "@type": "ListItem",
          "position": 2,
          "name": t.menuAbout || "Qui sommes-nous",
          "item": baseUrl + url
        });
      }

      schemas.push(breadcrumbList);
    }

    // Générer le JSON-LD
    return schemas.map(schema =>
      `<script type="application/ld+json">${JSON.stringify(schema, null, 2)}</script>`
    ).join('\n');
  });

  // 9. Minification HTML
  eleventyConfig.addTransform("htmlmin", async function (content, outputPath) {
    if (process.env.ELEVENTY_ENV === 'prod' && outputPath && outputPath.endsWith(".html")) {
      // html-minifier-next v7 is ESM-only; load it dynamically from this CJS config
      const { minify } = await import("html-minifier-next");
      return minify(content, {
        removeComments: true,
        collapseWhitespace: true,
        minifyCSS: true,
        minifyJS: true,
        // v9 n'minifie plus le JSON (ld+json, importmap, ...) par défaut :
        // sans cette option les blocs JSON-LD repartent indentés.
        minifyJSON: true,
      });
    }
    return content;
  });

  // 10. Copie des assets statiques
  eleventyConfig.addPassthroughCopy({ "src/assets/img": "assets/img" });
  eleventyConfig.addPassthroughCopy({ "src/assets/css": "assets/css" });
  // Polices auto-hébergées (cf. tools/selfhost-fonts.mjs)
  eleventyConfig.addPassthroughCopy({ "src/assets/fonts": "assets/fonts" });
  eleventyConfig.addPassthroughCopy({ "src/assets/js": "assets/js" });
  eleventyConfig.addPassthroughCopy({ "src/robots.txt": "robots.txt" });
  eleventyConfig.addPassthroughCopy({ "src/_redirects": "_redirects" });
  eleventyConfig.addPassthroughCopy({ "src/_headers": "_headers" });
  eleventyConfig.addPassthroughCopy({ "src/favicon.ico": "favicon.ico" });


  // 11. Support XML pour sitemap
  eleventyConfig.setTemplateFormats(["html", "md", "njk", "xml"]);

  return {
    dir: { input: "src", output: "_site" },
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
    xmlTemplateEngine: "njk",
    pathPrefix: PATH_PREFIX !== undefined ? PATH_PREFIX : ""
  };
};
