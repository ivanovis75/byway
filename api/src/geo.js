/**
 * Geometry on the sphere. No routing, no network — pure functions on
 * [lat, lon] pairs, so everything here is testable without a fixture.
 */

const EARTH_RADIUS_KM = 6371.0088;
const DEG = Math.PI / 180;

/** Great-circle distance in kilometres. */
export function distanceKm(a, b) {
  const dLat = (b[0] - a[0]) * DEG;
  const dLon = (b[1] - a[1]) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * DEG) * Math.cos(b[0] * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/** Compass bearing from a to b, degrees clockwise from north. */
export function bearing(a, b) {
  const lat1 = a[0] * DEG;
  const lat2 = b[0] * DEG;
  const dLon = (b[1] - a[1]) * DEG;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

/** Smallest angle between two bearings, 0..180. */
export function angleBetween(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Thin a polyline down to roughly one point every `stepKm`.
 * Route geometries arrive with thousands of points; every measurement
 * below is a loop over them, so thinning first keeps the cost sane.
 */
export function resample(points, stepKm) {
  const out = [points[0]];
  let since = 0;
  for (let i = 1; i < points.length; i++) {
    since += distanceKm(points[i - 1], points[i]);
    if (since >= stepKm) {
      out.push(points[i]);
      since = 0;
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

const CURVINESS_STEP_KM = 0.3;

/** Degrees of turning per kilometre — how much the road winds. */
export function curviness(points) {
  const p = resample(points, CURVINESS_STEP_KM);
  if (p.length < 3) return 0;
  let turn = 0;
  let km = 0;
  for (let i = 1; i < p.length - 1; i++) {
    turn += angleBetween(bearing(p[i - 1], p[i]), bearing(p[i], p[i + 1]));
    km += distanceKm(p[i - 1], p[i]);
  }
  return turn / Math.max(km, 1e-9);
}

/* Two routes count as the same road when their lines fall in the same
   cells of a coarse grid. 0.02° is roughly 2 km — fine enough to tell
   a different valley apart, coarse enough to ignore lane-level detail. */
const OVERLAP_CELL_DEG = 0.02;
const OVERLAP_STEP_KM = 0.5;
/* A walk is measured in the same way at a hundredth of the scale: at two
   kilometres a cell, two different ways across one town land in the same
   cells and read as one route. */
const FINE_CELL_DEG = 0.0004;
const FINE_STEP_KM = 0.02;

function gridCells(points, cell, step) {
  const cells = new Set();
  for (const p of resample(points, step)) {
    cells.add(`${Math.round(p[0] / cell)}_${Math.round(p[1] / cell)}`);
  }
  return cells;
}

/**
 * Share of the longer route that is already covered by the other, 0..1.
 *
 * The question a corridor list has to answer is "does this bring road the
 * driver has not been offered yet", and that is a share of the new route,
 * not of the old one. Measured the other way round, every loop looks like
 * a repeat: the four kilometres from Kavarna down to Cape Chirakman lie
 * inside the fourteen-kilometre way round through Bozhurets, so the
 * beautiful road scored a hundred per cent and was dropped.
 *
 * `fine` measures at walking scale instead of driving scale.
 */
export function overlap(a, b, fine = false) {
  const cell = fine ? FINE_CELL_DEG : OVERLAP_CELL_DEG;
  const step = fine ? FINE_STEP_KM : OVERLAP_STEP_KM;
  const cellsA = gridCells(a, cell, step);
  const cellsB = gridCells(b, cell, step);
  let shared = 0;
  for (const cell of cellsA) if (cellsB.has(cell)) shared++;
  return shared / Math.max(1, cellsA.size, cellsB.size);
}

/** Cumulative distance at each point of a polyline. */
export function cumulativeKm(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + distanceKm(points[i - 1], points[i]));
  }
  return cum;
}

/* Bulgaria with a margin, for sanity-checking what a search hands back.
   Asked for "Паве", Google answered with a point at 35.0, 46.4 — in Iran,
   two thousand kilometres away — and the tool would have planned a drive
   there. A name this tool cannot place in the country is a name it does
   not know. */
const BULGARIA_BOX = { south: 41.1, north: 44.3, west: 22.2, east: 28.8 };

export function inBulgaria([lat, lon]) {
  return (
    lat >= BULGARIA_BOX.south && lat <= BULGARIA_BOX.north &&
    lon >= BULGARIA_BOX.west && lon <= BULGARIA_BOX.east
  );
}
