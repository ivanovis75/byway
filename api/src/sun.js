/**
 * Where the sun is, and whether it will be in the driver's eyes.
 *
 * The position algorithm is the low-precision solar formula (accurate to
 * about a hundredth of a degree, far more than this needs). It was checked
 * against known values for Sofia: solar noon elevation 24.38° on 10 Dec
 * against a geometric expectation of 24.4°, 70.74° on 21 Jun, azimuth 180°
 * at noon, sunrise azimuth 122° in December.
 */

import { bearing, angleBetween, distanceKm } from "./geo.js";

const DEG = Math.PI / 180;

/** Sun altitude and azimuth (degrees) for a moment and a place. */
export function sunPosition(date, lat, lon) {
  const julianDay = date.getTime() / 86400000 + 2440587.5;
  const n = julianDay - 2451545.0;

  const meanLongitude = (280.460 + 0.9856474 * n) % 360;
  const meanAnomaly = (357.528 + 0.9856003 * n) % 360;
  const eclipticLongitude =
    meanLongitude +
    1.915 * Math.sin(meanAnomaly * DEG) +
    0.020 * Math.sin(2 * meanAnomaly * DEG);
  const obliquity = 23.439 - 0.0000004 * n;

  const rightAscension = Math.atan2(
    Math.cos(obliquity * DEG) * Math.sin(eclipticLongitude * DEG),
    Math.cos(eclipticLongitude * DEG)
  );
  const declination = Math.asin(
    Math.sin(obliquity * DEG) * Math.sin(eclipticLongitude * DEG)
  );

  let gmst = (18.697374558 + 24.06570982441908 * n) % 24;
  if (gmst < 0) gmst += 24;
  const hourAngle = (gmst * 15 + lon) * DEG - rightAscension;
  const latRad = lat * DEG;

  const altitude = Math.asin(
    Math.sin(latRad) * Math.sin(declination) +
      Math.cos(latRad) * Math.cos(declination) * Math.cos(hourAngle)
  );
  const azimuth = Math.atan2(
    -Math.sin(hourAngle),
    Math.tan(declination) * Math.cos(latRad) - Math.sin(latRad) * Math.cos(hourAngle)
  );

  return { altitude: altitude / DEG, azimuth: (azimuth / DEG + 360) % 360 };
}

/* Glare is the sun low enough to clear the sun visor and close enough to
   straight ahead to sit in the windscreen. Below the horizon it is gone;
   high up the visor handles it. */
const GLARE_MIN_ALTITUDE_DEG = -1;
const GLARE_MAX_ALTITUDE_DEG = 15;
const GLARE_MAX_OFFSET_DEG = 30;

/**
 * Share of the driving time (percent) spent with the sun in the eyes.
 * `segmentSeconds[i]` is the time from points[i] to points[i+1].
 */
export function glarePercent(points, segmentSeconds, departure) {
  const total = segmentSeconds.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;

  let elapsed = 0;
  let inGlare = 0;
  for (let i = 1; i < points.length; i++) {
    const when = new Date(departure.getTime() + elapsed * 1000);
    const sun = sunPosition(when, points[i][0], points[i][1]);
    const heading = bearing(points[i - 1], points[i]);
    const low =
      sun.altitude > GLARE_MIN_ALTITUDE_DEG && sun.altitude < GLARE_MAX_ALTITUDE_DEG;
    if (low && angleBetween(sun.azimuth, heading) < GLARE_MAX_OFFSET_DEG) {
      inGlare += segmentSeconds[i - 1];
    }
    elapsed += segmentSeconds[i - 1];
  }
  return (100 * inGlare) / total;
}

/**
 * Spread a total duration over the segments of a polyline by length.
 * Used when the router gives no per-segment timing; good enough for the
 * sun, which changes over tens of minutes, not seconds.
 */
export function spreadDuration(points, totalSeconds) {
  const lengths = [];
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const d = distanceKm(points[i - 1], points[i]);
    lengths.push(d);
    sum += d;
  }
  return lengths.map((d) => (d / Math.max(sum, 1e-9)) * totalSeconds);
}
