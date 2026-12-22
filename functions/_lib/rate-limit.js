const LIMIT = 10;
const WINDOW_SECONDS = 3600;

// Namespace KV partagé avec cedricv.com : clés préfixées « candc:booking: ».
function limitKeys(request, email) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return [`candc:booking:ip:${ip}`, `candc:booking:email:${String(email || "").trim().toLowerCase()}`];
}

async function readCounts(kv, keys) {
  return Promise.all(keys.map(async (key) => Number(await kv.get(key)) || 0));
}

/**
 * Trop de réservations créées depuis une heure par cette IP ou cet e-mail ?
 * Fail-open : un incident KV ne doit jamais bloquer une vraie réservation.
 */
export async function isBookingRateLimited({ request, env }, email) {
  if (!env.CONTACT_KV) return false;
  try {
    const counts = await readCounts(env.CONTACT_KV, limitKeys(request, email));
    return counts.some((count) => count >= LIMIT);
  } catch (error) {
    console.error("[booking] rate limit KV unavailable, fail-open:", error?.message || error);
    return false;
  }
}

/** Compte une réservation créée (les refus pour dates prises ne comptent pas). */
export async function recordBookingCreated({ request, env }, email) {
  if (!env.CONTACT_KV) return;
  const keys = limitKeys(request, email);
  try {
    const counts = await readCounts(env.CONTACT_KV, keys);
    await Promise.all(
      keys.map((key, index) =>
        env.CONTACT_KV.put(key, String(counts[index] + 1), { expirationTtl: WINDOW_SECONDS }),
      ),
    );
  } catch (error) {
    console.error("[booking] rate limit KV unavailable, fail-open:", error?.message || error);
  }
}
