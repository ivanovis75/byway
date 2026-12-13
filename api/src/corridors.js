/**
 * Corridors: the genuinely different ways to drive from A to B.
 *
 * A routing engine asked for "alternatives" returns small deviations from
 * its own best answer — it has no notion of going a different way round.
 * So the corridors are proposed here, by forcing the route through towns
 * that lie broadly between the endpoints, and then measured.
 */

import { TOWNS, PASSES, namingRank } from "./towns.js";
import { distanceKm, bearing, curviness, overlap, cumulativeKm, resample } from "./geo.js";
import { glarePercent } from "./sun.js";
import { route, routeAlternatives } from "./routing.js";
import { smallRoadRoutes } from "./valhalla.js";

/* How far off the straight line a town may sit and still be worth trying. */
const DEFAULT_SEARCH_WIDTH_KM = 70;
/* A town that makes the trip half as long again is a different journey. */
const MAX_DETOUR_FACTOR = 1.45;
/* A share alone is the wrong measure on a short trip. Maksim Gorki to
   Cape Chirakman is two kilometres as the crow flies, so the beautiful
   road round through Bozhurets scores 3.75 and was thrown away before it
   was ever measured — while in minutes it costs twenty. Whichever is the
   more generous wins, so the share governs long drives and these
   kilometres govern short ones. */
const MAX_DETOUR_KM = 15;
/* Towns closer than this to either end do not define a corridor — they
   are on the way out of town whatever road you take. A share of the trip
   as well, because twelve kilometres from each end of a fifteen-kilometre
   drive leaves nowhere at all to stand: Godech to Kalotina found not one
   candidate and came back as a single road. */
const MIN_FROM_ENDPOINT_KM = 12;
const MIN_FROM_ENDPOINT_SHARE = 0.25;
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
const MAX_CANDIDATES = 24;
/* How many routes are asked for at once. The courtesy server is shared;
   Google is not, but a burst of two dozen helps nobody. */
const ROUTING_CONCURRENCY = 6;
/* At most this many corridors come back. A paper map shows every road it
   has; cut the list to three or four and the tool stops being a map. */
const MAX_CORRIDORS = 10;
/* Small-road corridors are counted separately and listed after the rest:
   their times come from another router, on another clock. */
const MAX_SMALL_ROAD_CORRIDORS = 3;
/* How many approaches to the destination are tried on the small roads.
   The Valhalla instance is a courtesy service, so this stays low. */
const MAX_SMALL_ROAD_JOBS = 6;
/* A village this far from the destination is one of the ways in. Closer
   than the minimum and it is the destination's own street; further than
   the maximum and it is just a town on the way. */
const APPROACH_MIN_KM = 2;
const APPROACH_MAX_KM = 20;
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
  const margin = Math.min(MIN_FROM_ENDPOINT_KM, direct * MIN_FROM_ENDPOINT_SHARE);
  const candidates = [];

  for (const [name, point] of Object.entries(TOWNS)) {
    const viaFrom = distanceKm(from, point);
    const viaTo = distanceKm(point, to);
    if (viaFrom < margin || viaTo < margin) continue;
    const allowed = Math.max(direct * MAX_DETOUR_FACTOR, direct + MAX_DETOUR_KM);
    if (viaFrom + viaTo > allowed) continue;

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

/* Google Maps takes at most three intermediate points when the link is
   opened in a mobile browser (nine elsewhere). The phone is the case that
   matters here. */
const PIN_POINTS = 3;
/* Points looked at when choosing where to pin. A fixed step in kilometres
   does not work: five kilometres is right for a two-hundred-kilometre
   drive and leaves a two-kilometre walk with nothing to choose from, so
   every route got the same link. A count works at both scales. */
const PIN_SAMPLES = 40;
/* Pins are kept away from the ends, where every corridor shares the road
   and a pin would only add a stop. */
const PIN_MARGIN = 0.08;
/* Share of the trip two pins must be apart to be worth having both. */
const MIN_PIN_SEPARATION = 0.2;

/** Distance from a point to the nearest point of a line. */
function distanceToLine(point, line) {
  let nearest = Infinity;
  for (const other of line) {
    const d = distanceKm(point, other);
    if (d < nearest) nearest = d;
  }
  return nearest;
}

/**
 * Points that tie a map link to this corridor and no other.
 *
 * The forced town alone is not enough. Google is free to choose its own
 * way before and after it, and on Sofia-Kavarna it took the coast through
 * Burgas while the measured route went through Provadia: the row then
 * named a road the driver never drove. Pinning the places where this
 * corridor is furthest from the fastest one leaves no such room, and
 * those places are also what makes it a different journey at all.
 */
export function pinPoints(points, reference) {
  const length = cumulativeKm(points).pop() || 0;
  const step = Math.max(length / PIN_SAMPLES, 1e-3);
  const thinned = resample(points, step);
  const referenceThinned = resample(reference, step);
  const cum = cumulativeKm(thinned);
  const total = cum[cum.length - 1] || 1;

  const candidates = thinned
    .map((point, index) => ({
      point,
      position: cum[index] / total,
      apart: distanceToLine(point, referenceThinned),
    }))
    .filter((c) => c.position > PIN_MARGIN && c.position < 1 - PIN_MARGIN)
    .sort((a, b) => b.apart - a.apart);

  /* Most distinctive first, but never two pins on the same stretch: taking
     the best of each third put two of them four kilometres apart on
     Razgrad-Kavarna, which pins nothing the third one did not. */
  const pins = [];
  for (const candidate of candidates) {
    if (pins.length === PIN_POINTS) break;
    if (pins.some((p) => Math.abs(p.position - candidate.position) < MIN_PIN_SEPARATION)) continue;
    pins.push(candidate);
  }
  pins.sort((a, b) => a.position - b.position);
  return pins.map((p) => p.point);
}

/* How close the line must come for a place to count as passed, by naming
   rank. A city is named from further off because its ring road is still
   "през Варна"; a small town has to be driven through. Nine kilometres for
   everything called the Petrohan road "през Годеч", and Godech sits in the
   next valley, reached by turning off at Slivnitsa — the road only comes
   within 5.7 km of it, over a ridge. */
const PASSES_THROUGH_KM = [3, 9, 5, 3];
/* The reach is also capped at a share of the trip. Nine kilometres is a
   bypass on a two-hundred-kilometre drive and the next village along on a
   four-kilometre one: Maksim Gorki to Cape Chirakman came back "през
   Българево", after a village the road never touches. */
const PASSES_THROUGH_SHARE = 0.15;
const NAMING_STEP_KM = 1;
/* Names closer together than this along the route say the same thing. */
const MIN_NAME_SEPARATION = 0.17;
const MAX_NAMES = 3;
/* Share of the trip at each end where a name says nothing: every corridor
   leaves by the same streets. */
const NAME_END_MARGIN = 0.06;
/* A place this close to either end is a suburb of it, and naming a road
   after one tells the driver nothing: Sofia-Vratsa came back as "през
   Челопечене" once villages entered the table. Capped at a quarter of the
   trip, because on a twenty-four-kilometre drive twenty kilometres from
   each end leaves nothing at all — that drive lost the very village the
   driver had asked to go through. */
const NAME_MIN_FROM_ENDPOINT_KM = 20;
const NAME_MIN_FROM_ENDPOINT_SHARE = 0.25;

/** Towns the line actually goes through, in order of travel. */
export function townsPassed(points, extraPlaces) {
  const thinned = resample(points, NAMING_STEP_KM);
  const cum = cumulativeKm(thinned);
  const total = cum[cum.length - 1] || 1;
  /* Passes join here and nowhere else: they name a road but cannot anchor
     one, because there is no settlement to route through. */
  const places = { ...TOWNS, ...PASSES, ...extraPlaces };
  const start = thinned[0];
  const finish = thinned[thinned.length - 1];
  const endMargin = Math.min(NAME_MIN_FROM_ENDPOINT_KM, total * NAME_MIN_FROM_ENDPOINT_SHARE);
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
    const rank = namingRank(name);
    if (nearest > Math.min(PASSES_THROUGH_KM[rank], total * PASSES_THROUGH_SHARE)) continue;
    const position = cum[nearestIndex] / total;
    if (position <= NAME_END_MARGIN || position >= 1 - NAME_END_MARGIN) continue;
    /* A pass keeps its name however near the start, and so does a place
       the driver named: asking to go through Bozhurets and being told
       "през Каварна" is the tool arguing with the request. */
    if (rank > 0 && !(name in extraPlaces)) {
      if (distanceKm(point, start) < endMargin) continue;
      if (distanceKm(point, finish) < endMargin) continue;
    }
    passed.push({ name, position, rank });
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

  /* A suburb or a resort is a last resort: "през Русе, Плевен и Бухово"
     reads worse than "през Русе и Плевен", because the third name is a
     village outside Sofia that carries nothing. Keep them only when the
     road has nothing better to be named after. */
  const better = useful.filter((p) => p.rank < 3);
  if (better.length >= 2) useful = better;

  /* One name per stretch of the route, and where several places share a
     stretch, the one a driver would actually name. */
  const spread = [];
  for (const place of useful) {
    const last = spread[spread.length - 1];
    if (!last || place.position - last.position > MIN_NAME_SEPARATION) {
      spread.push(place);
    } else if (place.rank < last.rank) {
      spread[spread.length - 1] = place;
    }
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

/* Where a corridor has no place of its own to be named after, say which
   way it goes instead. Honest and still tells the two apart. */
const COMPASS = [
  [45, "северния"], [135, "източния"], [225, "южния"], [315, "западния"],
];

/**
 * Name a corridor after the place nearest to where it leaves the other.
 *
 * Two roads with no named place between them get the same name and the
 * one that comes second is dropped as a repeat. Between Godech and
 * Kalotina that is every road: the label is "направо" for all of them.
 * So when names collide, name the corridor after what makes it different.
 */
function distinguishingName(corridor, rival, forbidden) {
  const step = Math.max((cumulativeKm(corridor.points).pop() || 0) / PIN_SAMPLES, 1e-3);
  const mine = resample(corridor.points, step);
  const theirs = resample(rival.points, step);

  let apart = -1;
  let where = null;
  for (const point of mine) {
    const d = distanceToLine(point, theirs);
    if (d > apart) {
      apart = d;
      where = point;
    }
  }
  if (!where) return null;

  /* The same reach as ordinary naming. A wider one put "през Петрохан" on
     a road between Godech and Kalotina, because the pass happens to lie
     twelve kilometres away — the road never goes near it. */
  let nearest = Infinity;
  let name = null;
  for (const [place, point] of Object.entries({ ...TOWNS, ...PASSES })) {
    if (forbidden.has(place)) continue;
    const d = distanceKm(point, where);
    if (d < nearest && d <= PASSES_THROUGH_KM[namingRank(place)]) {
      nearest = d;
      name = place;
    }
  }
  if (name) return `през ${name}`;

  const heading = (bearing(nearestOn(theirs, where), where) + 360) % 360;
  const side = COMPASS.find(([limit]) => heading < limit) || COMPASS[0];
  return `по ${side[1]} път`;
}

/** The point of `line` closest to `point`. */
function nearestOn(line, point) {
  let best = line[0];
  let nearest = Infinity;
  for (const other of line) {
    const d = distanceKm(point, other);
    if (d < nearest) {
      nearest = d;
      best = other;
    }
  }
  return best;
}

/**
 * Compare the ways from `from` to `to`.
 *
 * `through` is a place the driver insists on; its corridor is always kept,
 * even when it resembles another, because it was asked for by name.
 */
export async function findCorridors({ from, to, through = null, departure = new Date(), searchWidthKm = DEFAULT_SEARCH_WIDTH_KM, googleKey = null, smallRoads = false }) {
  const jobs = [];
  if (through) jobs.push({ via: [through], pinned: true });
  for (const town of candidateTowns(from.point, to.point, searchWidthKm)) {
    jobs.push({ via: [town], pinned: false });
  }

  const measured = [];
  const failures = [];

  /* The direct job asks for the router's own alternatives as well: they
     are the roads no town can anchor, and they are what Google Maps shows
     the driver anyway. */
  try {
    for (const found of await routeAlternatives(from.point, to.point, { googleKey, departure })) {
      measured.push({ ...found, via: [], pinned: false, fromRouter: true });
    }
  } catch (error) {
    failures.push(`директно: ${error.message}`);
  }

  for (let i = 0; i < jobs.length; i += ROUTING_CONCURRENCY) {
    const batch = jobs.slice(i, i + ROUTING_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((job) =>
        route([from.point, ...job.via.map((v) => v.point), to.point], { googleKey, departure })
      )
    );
    results.forEach((result, index) => {
      const job = batch[index];
      const what = job.via.map((v) => v.name).join(", ") || "директно";
      if (result.status === "fulfilled") {
        measured.push({ ...result.value, via: job.via, pinned: job.pinned });
      } else {
        failures.push(`${what}: ${result.reason.message}`);
      }
    });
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
    /* The overlap test is a guess about routes we invented by forcing a
       town. The router's own alternatives are not guesses — it offers
       them because it judges them different, and they are the ones the
       driver will see in Google Maps. Keep them. */
    if (!candidate.fromRouter &&
        kept.some((k) => overlap(candidate.points, k.points) > SAME_ROAD_SHARE)) continue;
    kept.push(candidate);
  }
  kept.sort((a, b) => a.seconds - b.seconds);

  /* Asked for, never volunteered: these come from a different router on a
     different clock, so they are appended rather than sorted in among the
     others, and the answer says where they come from. */
  if (smallRoads) {
    /* Direct, and through each village that sits near the destination.
       Those are the approaches, and they are the whole point: the ways to
       Karadere are from Byala, from Goritsa, from Shkorpilovtsi, and the
       coastal track only appears once the route is made to come from that
       side. The main router's own candidates are no use here — a village
       five kilometres from the beach is too close to anchor an ordinary
       corridor, which is exactly why it anchors this one. */
    const approaches = Object.entries(TOWNS)
      .map(([name, point]) => ({ name, point, away: distanceKm(point, to.point) }))
      .filter((p) => p.away >= APPROACH_MIN_KM && p.away <= APPROACH_MAX_KM)
      .sort((a, b) => a.away - b.away)
      .slice(0, MAX_SMALL_ROAD_JOBS);

    const trips = [[from.point, to.point]].concat(
      approaches.map((p) => [from.point, p.point, to.point])
    );

    const found = [];
    for (let i = 0; i < trips.length; i += ROUTING_CONCURRENCY) {
      const results = await Promise.allSettled(
        trips.slice(i, i + ROUTING_CONCURRENCY).map(smallRoadRoutes)
      );
      for (const result of results) {
        if (result.status === "fulfilled") found.push(...result.value);
        /* One router being down is no reason to lose the rest of the
           answer, so a failure here is noted and the rest goes on. */
        else failures.push(`малките пътища: ${result.reason.message}`);
      }
    }

    found.sort((a, b) => a.seconds - b.seconds);
    let added = 0;
    for (const candidate of found) {
      if (added === MAX_SMALL_ROAD_CORRIDORS) break;
      if (kept.some((k) => overlap(candidate.points, k.points) > SAME_ROAD_SHARE)) continue;
      kept.push({ ...candidate, via: [], pinned: false, smallRoads: true });
      added++;
    }
  }

  const extraPlaces = through ? { [through.name]: through.point } : {};
  for (const corridor of kept) {
    corridor.passed = townsPassed(corridor.points, extraPlaces);
  }

  let shared = new Set(kept[0].passed.map((p) => p.name));
  for (const corridor of kept.slice(1)) {
    const names = new Set(corridor.passed.map((p) => p.name));
    shared = new Set([...shared].filter((n) => names.has(n)));
  }

  /* What the driver asked for comes first and is never cut by the limit.
     Kavarna to Razgrad with a stop at Lozenets lost the stop altogether:
     going through it costs three hours, so that corridor sorted eleventh
     in a list of ten and fell off the end without a word. */
  const ordered = kept.filter((c) => c.pinned).concat(kept.filter((c) => !c.pinned));

  /* Times and the unsteered link are measured against the fastest ordinary
     corridor, not against a detour the driver asked for. */
  const reference = kept.find((c) => !c.pinned && !c.smallRoads) || kept[0];
  const fastest = reference.seconds;
  const quickest = reference.points;


  /* Two corridors that end up with the same name are the same journey as
     far as the driver is concerned, whatever the geometry says. Keep the
     faster one: Burgas-Kavarna was showing "през Долни чифлик и Балчик"
     twice, at 171 and 186 km. */
  const ends = new Set([from.name, to.name]);
  const seen = new Map();
  const named = [];
  for (const corridor of ordered) {
    let label = nameCorridor(corridor.passed, shared, corridor.via.map((v) => v.name));
    if (seen.has(label)) {
      /* Dropping the corridor was the wrong answer to a name clash: it is
         a different road, and the list exists to show different roads.
         Sofia-Varna came back with one corridor out of nine because the
         rest collided on a name. So try a better name, then a plainer
         one, and failing both say how long it is — never say nothing. */
      const renamed = distinguishingName(corridor, seen.get(label), ends);
      for (const attempt of [renamed, `${renamed || label}, ${Math.round(corridor.km)} км`]) {
        if (!attempt || seen.has(attempt)) continue;
        label = attempt;
        break;
      }
      if (seen.has(label)) label = `${label}, ${Math.round(corridor.seconds / 60)} мин`;
    }
    seen.set(label, corridor);
    named.push({ corridor, label });
    if (named.filter((n) => !n.corridor.smallRoads && !n.corridor.pinned).length === MAX_CORRIDORS) break;
  }

  return named.map(({ corridor, label }) => ({
    label,
    km: Math.round(corridor.km),
    minutes: Math.round(corridor.seconds / 60),
    minutesSlowerThanFastest: Math.round((corridor.seconds - fastest) / 60),
    curvinessDegPerKm: Math.round(curviness(corridor.points)),
    sunInEyesPercent: Math.round(glarePercent(corridor.points, corridor.segmentSeconds, departure)),
    via: corridor.via.map((v) => v.name),
    smallRoads: Boolean(corridor.smallRoads),
    /* Only the fastest is left unpinned: it is the router's own answer to
       the question Google Maps will ask anyway, so it needs no steering,
       and without stops the map still offers its alternatives to look at.
       Everything else is pinned, the router's own alternatives included —
       they have no forced town, and leaving them unpinned gave the first
       three rows of Razgrad-Kavarna the same link, so tapping any of them
       drove the same road. */
    googleMapsUrl: googleMapsLink(
      from,
      to,
      corridor.points === quickest ? [] : pinPoints(corridor.points, quickest)
    ),
    source: corridor.source,
    points: corridor.points,
  }));
}

/** A link that starts the drive in Google Maps along the corridor. */
export function googleMapsLink(from, to, pins, travelMode = "driving") {
  const point = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
  const waypoints = pins.map(point).join("|");
  return (
    `https://www.google.com/maps/dir/?api=1&travelmode=${travelMode}` +
    `&origin=${point(from.point)}` +
    /* A typed house number beats a point: OpenStreetMap has almost no
       house numbers in Bulgaria, Google does, so let Google resolve the
       words when the person wrote any. */
    `&destination=${/\d/.test(to.query || "") ? encodeURIComponent(to.query) : point(to.point)}` +
    (waypoints ? `&waypoints=${encodeURIComponent(waypoints)}` : "")
  );
}
