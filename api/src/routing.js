/**
 * Road routing.
 *
 * Two sources, chosen by whether a Google key is configured:
 *
 * - Google Routes, when `GOOGLE_MAPS_KEY` is set. Its times account for
 *   traffic at the hour of departure and, the reason this exists, they are
 *   the same times the driver sees after tapping through to Google Maps.
 *   With OSRM alone the corridors came back in a different order than the
 *   map then showed, which makes the comparison worse than useless.
 *
 * - OSRM's public demo server otherwise, so the tool works with no key.
 *   Its times come from fixed speeds per road class: fine for telling
 *   corridors apart, not for promising an arrival.
 */

import { spreadDuration } from "./sun.js";

const OSRM_BASE = "https://router.project-osrm.org";
const GOOGLE_ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const ROUTE_TIMEOUT_MS = 20000;

/* OSRM refuses a request that does not say who is making it: the same
   call returns 403 without a User-Agent and 200 with one. Cloudflare
   Workers send none by default, so it has to be set here. */
const USER_AGENT = "byway/1.0 (route corridor comparison for Bulgaria)";

/**
 * Route through the given [lat, lon] points in order.
 * `options.googleKey` picks the source; `options.departure` is a Date used
 * for traffic and ignored by OSRM.
 * Returns { points, segmentSeconds, km, seconds, source }.
 */
export async function route(waypoints, options = {}) {
  const found = await routeAll(waypoints, options, false);
  return found[0];
}

/**
 * The router's own alternatives between two points, best first.
 *
 * Forcing a route through a town finds the wide detours, but it cannot
 * find the two ways round a hill fifteen kilometres apart: no town sits
 * between them. Godech to Kalotina came back as a single road while Google
 * Maps offered three. The router already knows them, so ask.
 *
 * Only for a plain pair of points — both routers refuse alternatives once
 * the route has to pass through something.
 */
export async function routeAlternatives(from, to, options = {}) {
  return routeAll([from, to], options, true);
}

async function routeAll(waypoints, options, alternatives) {
  const wanted = alternatives && waypoints.length === 2;
  if (options.googleKey) {
    return routeWithGoogle(waypoints, options.googleKey, options.departure, wanted);
  }
  return routeWithOsrm(waypoints, wanted);
}

async function routeWithOsrm(waypoints, alternatives = false) {
  const coords = waypoints
    .map(([lat, lon]) => `${lon.toFixed(5)},${lat.toFixed(5)}`)
    .join(";");
  const url =
    `${OSRM_BASE}/route/v1/driving/${coords}` +
    `?overview=full&geometries=geojson&annotations=duration` +
    (alternatives ? "&alternatives=3" : "");

  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`маршрутизаторът отговори с ${response.status}`);

  const body = await response.json();
  if (body.code !== "Ok" || !body.routes?.length) {
    throw new Error(`маршрутизаторът не намери път (${body.code || "без код"})`);
  }

  return body.routes.map((found) => {
    const points = found.geometry.coordinates.map(([lon, lat]) => [lat, lon]);

    /* OSRM reports a duration per node pair, but only when annotations
       survive the whole response; when the lengths disagree, spread the
       total rather than silently misaligning the timings. */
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
      source: "OSRM, без трафик",
    };
  });
}

const asWaypoint = ([lat, lon]) => ({
  location: { latLng: { latitude: lat, longitude: lon } },
});

/* Google rejects a departure in the past, and a trip planned for this
   morning still deserves an answer. */
const FUTURE_MARGIN_MS = 60000;

async function routeWithGoogle(waypoints, key, departure, alternatives = false) {
  const body = {
    origin: asWaypoint(waypoints[0]),
    destination: asWaypoint(waypoints[waypoints.length - 1]),
    travelMode: "DRIVE",
    polylineQuality: "HIGH_QUALITY",
  };
  if (waypoints.length > 2) {
    body.intermediates = waypoints.slice(1, -1).map(asWaypoint);
  } else if (alternatives) {
    body.computeAlternativeRoutes = true;
  }

  const leavingAt = departure instanceof Date ? departure : new Date();
  if (leavingAt.getTime() > Date.now() + FUTURE_MARGIN_MS) {
    body.routingPreference = "TRAFFIC_AWARE_OPTIMAL";
    body.departureTime = leavingAt.toISOString();
  } else {
    body.routingPreference = "TRAFFIC_AWARE";
  }

  const response = await fetch(GOOGLE_ROUTES_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask":
        "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Google отговори с ${response.status}: ${detail.slice(0, 160)}`);
  }

  const data = await response.json();
  if (!data.routes?.length) throw new Error("Google не намери път");

  return data.routes.map((found) => {
    const points = decodePolyline(found.polyline.encodedPolyline);
    const seconds = Number(String(found.duration).replace("s", ""));
    return {
      points,
      /* Google reports one duration for the whole route; the sun needs a
         time at each point, and spreading by length is close enough for
         something that moves a degree every four minutes. */
      segmentSeconds: spreadDuration(points, seconds),
      km: found.distanceMeters / 1000,
      seconds,
      source: body.departureTime ? "Google, с трафик за часа на тръгване" : "Google",
    };
  });
}

/**
 * The encoded polyline format into [lat, lon] pairs.
 *
 * `scale` is what the integers are divided by: Google writes five decimal
 * places, Valhalla six, and the same reader serves both.
 */
export function decodePolyline(encoded, scale = 1e5) {
  const points = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lon += result & 1 ? ~(result >> 1) : result >> 1;

    points.push([lat / scale, lon / scale]);
  }
  return points;
}

/**
 * Where Google thinks a written place is.
 *
 * OpenStreetMap knows the villages, the passes and the streets, and is
 * blind to the clubs, the bars and half the landmarks: "клуб Паве" came
 * back as something on a street called Златовръх, two kilometres from the
 * real door. Google knows those.
 *
 * It is asked through the routing call rather than a geocoding service so
 * that the key can stay restricted to the Routes API and nothing else.
 * The anchor only gives the request a starting point; a short route is
 * cheaper to ask for than a long one, so pass somewhere near.
 */
export async function locateWithGoogle(text, anchor, key) {
  const response = await fetch(GOOGLE_ROUTES_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "routes.legs.endLocation.latLng,geocodingResults",
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: anchor[0], longitude: anchor[1] } } },
      destination: { address: text },
      travelMode: "DRIVE",
      regionCode: "BG",
    }),
    signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Google (търсене на място) отговори ${response.status}`);
  }
  const data = await response.json();
  const legs = data.routes?.[0]?.legs;
  const found = legs?.[legs.length - 1]?.endLocation?.latLng;
  if (!found) return null;
  return {
    name: text,
    point: [found.latitude, found.longitude],
    kind: "",
    where: "",
    source: "Google",
  };
}
