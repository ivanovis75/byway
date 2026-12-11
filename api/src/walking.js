/**
 * Ways to walk somewhere.
 *
 * A walk is a different question from a drive, not the same question at
 * four kilometres an hour. It can take the steps, the path through the
 * park and the seafront, which no car router will offer; bends mean
 * nothing on nine hundred metres; and what it costs is the climb. So this
 * reports the climb instead of the bends, and keeps the sun, because
 * walking into a low sun for half an hour is its own kind of unpleasant.
 */

import { walkRoutes, climbMetres } from "./valhalla.js";
import { glarePercent } from "./sun.js";
import { townsPassed, googleMapsLink, pinPoints } from "./corridors.js";
import { overlap } from "./geo.js";

/* Two walks that share this much of their length are one walk. */
const SAME_WALK_SHARE = 0.85;
const MAX_WALKS = 3;
/* Names for the ways when nothing on the map tells them apart — in a town
   the route passes no village, and "през Каварна" says nothing to someone
   already standing in Каварна. */
const BY_LENGTH = ["най-пряко", "по-дълго", "най-дълго"];
const MAX_NAMES = 2;

/** The ways to walk from one place to another, the shortest first. */
export async function findWalks({ from, to, departure = new Date() }) {
  const found = await walkRoutes(from.point, to.point);
  if (!found.length) throw new Error("не намерих пешеходен път дотам");

  const kept = [];
  for (const walk of found) {
    if (kept.length === MAX_WALKS) break;
    if (kept.some((k) => overlap(walk.points, k.points, true) > SAME_WALK_SHARE)) continue;
    kept.push(walk);
  }
  kept.sort((a, b) => a.km - b.km);

  const climbs = await Promise.all(
    kept.map((walk) =>
      /* The terrain is a nicety: losing it is no reason to lose the walk. */
      climbMetres(walk.points).catch(() => null)
    )
  );

  const shortest = kept[0];
  return kept.map((walk, index) => ({
    label: nameWalk(walk, index),
    km: Math.round(walk.km * 100) / 100,
    minutes: Math.round(walk.seconds / 60),
    minutesLongerThanShortest: Math.round((walk.seconds - shortest.seconds) / 60),
    climbMetres: climbs[index],
    sunInEyesPercent: Math.round(glarePercent(walk.points, walk.segmentSeconds, departure)),
    /* Without points of its own every way out came back with the same
       link, so all three walked the same street. Only the shortest needs
       none: it is what Google Maps answers anyway. */
    googleMapsUrl: googleMapsLink(
      from,
      to,
      index === 0 ? [] : pinPoints(walk.points, shortest.points),
      "walking"
    ),
    source: walk.source,
    points: walk.points,
  }));
}

/** What to call a way: where it goes, or failing that, how long it is. */
function nameWalk(walk, index) {
  const names = townsPassed(walk.points, {})
    .map((place) => place.name)
    .slice(0, MAX_NAMES);
  if (names.length) return `през ${names.join(" и ")}`;
  return BY_LENGTH[index] || `вариант ${index + 1}`;
}
