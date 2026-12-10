/**
 * Corridors: the genuinely different ways to drive from A to B.
 *
 * A routing engine asked for "alternatives" returns small deviations from
 * its own best answer — it has no notion of going a different way round.
 * So the corridors are proposed here, by forcing the route through towns
 * that lie broadly between the endpoints, and then measured.
 */

import { TOWNS } from "./towns.js";
import { distanceKm, curviness, overlap, cumulativeKm, resample } from "./geo.js";
import { glarePercent } from "./sun.js";
import { route } from "./routing.js";

/* How far off the straight line a town may sit and still be worth trying. */
const DEFAULT_SEARCH_WIDTH_KM = 70;
/* A town that makes the trip half as long again is a different journey. */
const MAX_DETOUR_FACTOR = 1.45;
/* Towns closer than this to either end do not define a corridor. */
const MIN_FROM_ENDPOINT_KM = 12;
/* Two routes sharing this much of their length are the same road. */
const SAME_ROAD_SHARE = 0.80;
/* How much slower than the fastest a corridor may be and still be a
   choice rather than a different trip. An absolute figure, not a share:
   a share that suits a two-hour drive lets absurd ways through on a
   six-hour one — Sofia–Kavarna was offering a detour past the Turkish
   border at +143 minutes. Three quarters of an hour is about the most
   anyone trades for a nicer road. */
const MAX_EXTRA_SECONDS = 75 * 60;
/* Keep the work bounded: the routing service is a shared courtesy. */
const MAX_CANDIDATES = 12;
/* The first few picks are the towns closest to the straight line — the
   near-identical variations people expect to see. The rest are chosen
   for distance from each other, because that is where the genuinely
   different ways hide. Sorting purely by closeness, as this did at
   first, buried them: on Sofia–Kavarna the southern corridor over the
   Aytos pass came 52nd, though it lengthens the trip by only 6%. */
const CLOSE_PICKS = 3;

/** Towns that could plausibly anchor a corridor between two points. */
function candidateTowns(from, to, searchWidthKm) {
  const direct = distanceKm(from, to);
  const candidates = [];

  for (const [name, point] of Object.entries(TOWNS)) {
    const viaFrom = distanceKm(from, point);
    const viaTo = distanceKm(point, to);
    if (viaFrom < MIN_FROM_ENDPOINT_KM || viaTo < MIN_FROM_ENDPOINT_KM) continue;
    if ((viaFrom + viaTo) / direct > MAX_DETOUR_FACTOR) continue;

    const offLine = (viaFrom + viaTo - direct) / 2;
    if (offLine > searchWidthKm) continue;
    candidates.push({ name, point, offLine });
  }
  if (candidates.length <= MAX_CANDIDATES) return candidates;

  candidates.sort((a, b) => a.offLine - b.offLine);
  const picked = candidates.slice(0, CLOSE_PICKS);
  const rest = candidates.slice(CLOSE_PICKS);

  while (picked.length < MAX_CANDIDATES && rest.length) {
    let bestIndex = 0;
    let bestDistance = -1;
    rest.forEach((candidate, index) => {
      const nearestPicked = Math.min(
        ...picked.map((p) => distanceKm(p.point, candidate.point))
      );
      if (nearestPicked > bestDistance) {
        bestDistance = nearestPicked;
        bestIndex = index;
      }
    });
    picked.push(rest.splice(bestIndex, 1)[0]);
  }
  return picked;
}

/* A town counts as "passed" when the line comes this close. */
const PASSES_THROUGH_KM = 9;
const NAMING_STEP_KM = 1;
/* Names closer together than this along the route say the same thing. */
const MIN_NAME_SEPARATION = 0.17;
const MAX_NAMES = 3;

/** Towns the line actually goes through, in order of travel. */
function townsPassed(points, extraPlaces) {
  const thinned = resample(points, NAMING_STEP_KM);
  const cum = cumulativeKm(thinned);
  const total = cum[cum.length - 1] || 1;
  const places = { ...TOWNS, ...extraPlaces };
  const passed = [];

  for (const [name, point] of Object.entries(places)) {
    let nearest = Infinity;
    let nearestIndex = 0;
    for (let i = 0; i < thinned.length; i++) {
      const d = distanceKm(point, thinned[i]);
      if (d < nearest) {
        nearest = d;
        nearestIndex = i;
      }
    }
    if (nearest > PASSES_THROUGH_KM) continue;
    const position = cum[nearestIndex] / total;
    if (position <= 0.06 || position >= 0.94) continue;
    passed.push({ name, position });
  }

  passed.sort((a, b) => a.position - b.position);
  return passed;
}

/**
 * Name a corridor by the towns that tell it apart from the others.
 * `shared` holds names every corridor passes — they carry no information.
 */
function nameCorridor(passed, shared, mustInclude) {
  let useful = passed.filter((p) => !shared.has(p.name));
  if (!useful.length) useful = passed;

  const spread = [];
  for (const place of useful) {
    const last = spread[spread.length - 1];
    if (!last || place.position - last.position > MIN_NAME_SEPARATION) spread.push(place);
  }
  for (const name of mustInclude) {
    if (spread.some((p) => p.name === name)) continue;
    const found = useful.find((p) => p.name === name);
    if (found) spread.push(found);
  }
  spread.sort((a, b) => a.position - b.position);

  let chosen = spread;
  if (spread.length > MAX_NAMES) {
    chosen = [spread[0], spread[Math.floor(spread.length / 2)], spread[spread.length - 1]];
    for (const name of mustInclude) {
      if (chosen.some((p) => p.name === name)) continue;
      const found = spread.find((p) => p.name === name);
      if (found) chosen[1] = found;
    }
    chosen.sort((a, b) => a.position - b.position);
  }

  const names = chosen.map((p) => p.name);
  if (!names.length) return "направо";
  if (names.length === 1) return `през ${names[0]}`;
  return `през ${names.slice(0, -1).join(", ")} и ${names[names.length - 1]}`;
}

/**
 * Compare the ways from `from` to `to`.
 *
 * `through` is a place the driver insists on; its corridor is always kept,
 * even when it resembles another, because it was asked for by name.
 */
export async function findCorridors({ from, to, through = null, departure = new Date(), searchWidthKm = DEFAULT_SEARCH_WIDTH_KM, googleKey = null }) {
  const jobs = [{ via: [], pinned: false }];
  if (through) jobs.push({ via: [through], pinned: true });
  for (const town of candidateTowns(from.point, to.point, searchWidthKm)) {
    jobs.push({ via: [town], pinned: false });
  }

  const measured = [];
  const failures = [];
  for (const job of jobs) {
    const waypoints = [from.point, ...job.via.map((v) => v.point), to.point];
    try {
      const found = await route(waypoints, { googleKey, departure });
      measured.push({ ...found, via: job.via, pinned: job.pinned });
    } catch (error) {
      failures.push(`${job.via.map((v) => v.name).join(", ") || "директно"}: ${error.message}`);
    }
  }
  if (!measured.length) {
    throw new Error(`нито един маршрут не се сметна — ${failures[0] || "без подробности"}`);
  }

  measured.sort((a, b) => a.seconds - b.seconds);

  /* A corridor the driver asked for by name is kept whatever it costs. */
  const fastestSeconds = measured[0].seconds;
  const worthShowing = measured.filter(
    (m) => m.pinned || m.seconds <= fastestSeconds + MAX_EXTRA_SECONDS
  );

  const kept = worthShowing.filter((m) => m.pinned);
  for (const candidate of worthShowing) {
    if (candidate.pinned) continue;
    if (kept.some((k) => overlap(candidate.points, k.points) > SAME_ROAD_SHARE)) continue;
    kept.push(candidate);
  }
  kept.sort((a, b) => a.seconds - b.seconds);

  const extraPlaces = through ? { [through.name]: through.point } : {};
  for (const corridor of kept) {
    corridor.passed = townsPassed(corridor.points, extraPlaces);
  }

  let shared = new Set(kept[0].passed.map((p) => p.name));
  for (const corridor of kept.slice(1)) {
    const names = new Set(corridor.passed.map((p) => p.name));
    shared = new Set([...shared].filter((n) => names.has(n)));
  }

  const fastest = kept[0].seconds;
  return kept.map((corridor) => ({
    label: nameCorridor(corridor.passed, shared, corridor.via.map((v) => v.name)),
    km: Math.round(corridor.km),
    minutes: Math.round(corridor.seconds / 60),
    minutesSlowerThanFastest: Math.round((corridor.seconds - fastest) / 60),
    curvinessDegPerKm: Math.round(curviness(corridor.points)),
    sunInEyesPercent: Math.round(glarePercent(corridor.points, corridor.segmentSeconds, departure)),
    via: corridor.via.map((v) => v.name),
    googleMapsUrl: googleMapsLink(from, to, corridor.via),
    source: corridor.source,
    points: corridor.points,
  }));
}

/** A link that starts the drive in Google Maps with the corridor's stops. */
export function googleMapsLink(from, to, via) {
  const point = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
  const waypoints = via.map((v) => point(v.point)).join("|");
  return (
    "https://www.google.com/maps/dir/?api=1&travelmode=driving" +
    `&origin=${point(from.point)}` +
    /* A typed house number beats a point: OpenStreetMap has almost no
       house numbers in Bulgaria, Google does, so let Google resolve the
       words when the person wrote any. */
    `&destination=${/\d/.test(to.query || "") ? encodeURIComponent(to.query) : point(to.point)}` +
    (waypoints ? `&waypoints=${encodeURIComponent(waypoints)}` : "")
  );
}
