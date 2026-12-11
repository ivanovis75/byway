/**
 * Routes from Valhalla: the ones that use small roads, and the ones on foot.
 *
 * Google and OSRM both keep to the asphalt. That is right for most of a
 * trip and wrong at the end of one: from Shkorpilovtsi to the Karadere
 * beach they drive thirty kilometres inland and back, because the road
 * along the shore is a track. Valhalla has a dial for exactly this, so
 * these roads come from there rather than from a second guess about the
 * main router.
 *
 * The instance is the public one FOSSGIS runs for OpenStreetMap. It is a
 * courtesy, like the OSRM demo: fine for one driver, not for a crowd.
 */

import { spreadDuration } from "./sun.js";
import { decodePolyline } from "./routing.js";

const HOST = "https://valhalla1.openstreetmap.de";
const USER_AGENT = "byway/1.0 (route corridor comparison for Bulgaria)";
/* How willingly it drives on tracks, from 0 to 1. At 0 it answers like
   any other car router, which is not what this module is for. */
const USE_TRACKS = 1;
const WANTED_ALTERNATES = 2;
/* Valhalla writes six decimal places into the polyline, Google five. */
const POLYLINE_SCALE = 1e6;
const SOURCE = "Valhalla, по малките пътища, без трафик";
const WALKING_SOURCE = "Valhalla, пеша";
/* Height comes back as [distance, metres] pairs; only the climbs are
   added up, because what a walk costs is the going up. */
const CLIMB_NOISE_M = 1;
/* Points sent to the height service for one route. */
const HEIGHT_SAMPLES = 60;

/**
 * The ways a car can take through the given points, tracks included.
 *
 * Alternates are asked for only on a plain pair: forcing the route through
 * a village already says which way to go, and Valhalla returns none then.
 */
export async function smallRoadRoutes(waypoints) {
  const query = {
    locations: waypoints.map(([lat, lon]) => ({ lat, lon })),
    costing: "auto",
    costing_options: { auto: { use_tracks: USE_TRACKS } },
    directions_options: { units: "kilometers" },
  };
  if (waypoints.length === 2) query.alternates = WANTED_ALTERNATES;

  return ask(query, SOURCE);
}

/**
 * The ways to walk between two points.
 *
 * A walk is not a drive at four kilometres an hour: it can take the steps,
 * the path through the park and the seafront, none of which a car router
 * will offer, and what it costs is the climb rather than the bends.
 */
export async function walkRoutes(from, to) {
  return ask(
    {
      locations: [
        { lat: from[0], lon: from[1] },
        { lat: to[0], lon: to[1] },
      ],
      costing: "pedestrian",
      alternates: WANTED_ALTERNATES,
      directions_options: { units: "kilometers" },
    },
    WALKING_SOURCE
  );
}

/** Metres climbed along a line, as Valhalla reads the terrain. */
export async function climbMetres(points) {
  /* The profile is asked for at a coarser step than the route is drawn:
     every point of a four-kilometre walk would be a needlessly large
     request, and a climb is not hidden between two neighbouring points. */
  const step = Math.max(1, Math.ceil(points.length / HEIGHT_SAMPLES));
  const shape = points.filter((_, i) => i % step === 0).map(([lat, lon]) => ({ lat, lon }));
  if (shape.length < 2) return 0;

  const response = await fetch(
    `${HOST}/height?json=${encodeURIComponent(JSON.stringify({ shape, range: true }))}`,
    { headers: { "User-Agent": USER_AGENT } }
  );
  if (!response.ok) throw new Error(`Valhalla (височина) отговори ${response.status}`);
  const data = await response.json();

  let climb = 0;
  const heights = (data.range_height || []).map((pair) => pair[1]);
  for (let i = 1; i < heights.length; i++) {
    const rise = heights[i] - heights[i - 1];
    if (rise > CLIMB_NOISE_M) climb += rise;
  }
  return Math.round(climb);
}

async function ask(query, source) {
  const response = await fetch(`${HOST}/route?json=${encodeURIComponent(JSON.stringify(query))}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!response.ok) {
    throw new Error(`Valhalla отговори ${response.status}`);
  }
  const data = await response.json();

  /* The best route arrives under `trip`, the rest under `alternates`,
     each wrapped in a trip of its own. */
  const trips = [data.trip, ...(data.alternates || []).map((a) => a.trip)].filter(Boolean);
  return trips.map((trip) => asRoute(trip, source));
}

function asRoute(trip, source) {
  const points = [];
  for (const leg of trip.legs) {
    for (const point of decodePolyline(leg.shape, POLYLINE_SCALE)) {
      /* Legs meet at a shared point; keeping both would make a zero-length
         step, and the sun would then be asked about a heading of nothing. */
      const last = points[points.length - 1];
      if (last && last[0] === point[0] && last[1] === point[1]) continue;
      points.push(point);
    }
  }
  const seconds = trip.summary.time;
  return {
    points,
    segmentSeconds: spreadDuration(points, seconds),
    km: trip.summary.length,
    seconds,
    source,
  };
}
