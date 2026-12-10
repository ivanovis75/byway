/**
 * Road routing.
 *
 * The public OSRM demo server is a courtesy service with no key and no
 * guarantees. It is fine for one person planning a trip and will start
 * refusing under real load — if this tool ever gets users, the fix is a
 * routing server of our own, not a workaround here.
 */

import { spreadDuration } from "./sun.js";

const OSRM_BASE = "https://router.project-osrm.org";
const ROUTE_TIMEOUT_MS = 20000;

/* OSRM refuses a request that does not say who is making it: the same
   call returns 403 without a User-Agent and 200 with one. Cloudflare
   Workers send none by default, so it has to be set here. */
const USER_AGENT = "byway/1.0 (route corridor comparison for Bulgaria)";

/**
 * Route through the given [lat, lon] points in order.
 * Returns { points, segmentSeconds, km, seconds }.
 */
export async function route(waypoints) {
  const coords = waypoints
    .map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`)
    .join(";");
  const url =
    `${OSRM_BASE}/route/v1/driving/${coords}` +
    `?overview=full&geometries=geojson&annotations=duration`;

  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`маршрутизаторът отговори с ${response.status}`);
  }
  const body = await response.json();
  if (body.code !== "Ok" || !body.routes?.length) {
    throw new Error(`маршрутизаторът не намери път (${body.code || "без код"})`);
  }

  const found = body.routes[0];
  const points = found.geometry.coordinates.map(([lon, lat]) => [lat, lon]);

  /* OSRM reports a duration per node pair, but only when annotations
     survive the whole response; when the lengths disagree, fall back to
     spreading the total rather than silently misaligning the timings. */
  let segmentSeconds = [];
  for (const leg of found.legs) {
    segmentSeconds = segmentSeconds.concat(leg.annotation?.duration || []);
  }
  if (segmentSeconds.length !== points.length - 1) {
    segmentSeconds = spreadDuration(points, found.duration);
  }

  return {
    points,
    segmentSeconds,
    km: found.distance / 1000,
    seconds: found.duration,
  };
}
