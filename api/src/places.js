/**
 * Turning what a person typed into a point on the map.
 */

import { TOWNS } from "./towns.js";
import { distanceKm } from "./geo.js";

const GEOCODE_TIMEOUT_MS = 10000;

/* Nominatim asks every caller to identify itself; anonymous traffic from
   data centres gets refused. */
const USER_AGENT = "byway/1.0 (route corridor comparison for Bulgaria)";

/* A whole province carries the same name as its capital but sits at the
   centre of its area — "Разград" the province resolves 15 km from
   "Разград" the town, in a different village. Offering those as
   destinations sends people to the wrong place. */
const ADMINISTRATIVE_TYPES = new Set([
  "state", "state_district", "county", "country",
  "region", "province", "municipality", "postcode", "political",
]);

const TYPE_LABELS = {
  city: "град", town: "град", village: "село", hamlet: "махала",
  suburb: "квартал", neighbourhood: "квартал", isolated_dwelling: "колиби",
  locality: "местност", residential: "улица", living_street: "улица",
  pedestrian: "улица", unclassified: "улица", road: "улица",
  tertiary: "път", secondary: "път", primary: "път", trunk: "път",
  motorway: "магистрала", river: "река", reservoir: "язовир",
  water: "водоем", peak: "връх", monastery: "манастир",
};

/* Bulgarian addresses are written with abbreviations that the geocoder
   cannot parse: "ул. Васил Левски, Разград" returns nothing at all,
   while the same text without "ул." finds the street immediately. */
const ABBREVIATIONS = /(^|[\s,])(бул|ул|пл|кв|жк)\.?\s*/gi;
const SINGLE_LETTER_ABBREVIATIONS = /(^|[\s,])(с|гр|м|х)\.\s*/gi;

export function cleanQuery(text) {
  return text
    .replace(ABBREVIATIONS, "$1")
    .replace(SINGLE_LETTER_ABBREVIATIONS, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/* Substring matching is right for the suggestions under the box, where a
   person picks; it is wrong for a name taken at its word. "Паве" contains
   nothing but the first four letters of "Павел баня", and the tool
   answered with the town, confident and wrong. `exact` lets the caller
   tell the two cases apart. */
function matchingTowns(query) {
  const needle = query.toLowerCase();
  return Object.entries(TOWNS)
    .filter(([name]) => name.toLowerCase().includes(needle))
    .map(([name, point]) => ({
      name,
      point,
      kind: "град",
      source: "списък",
      exact: name.toLowerCase() === needle,
    }));
}

async function searchNominatim(query) {
  const url =
    "https://nominatim.openstreetmap.org/search" +
    `?format=jsonv2&countrycodes=bg&limit=8&q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "bg" },
    signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Nominatim ${response.status}`);
  const rows = await response.json();

  return rows
    .filter((row) => !ADMINISTRATIVE_TYPES.has(row.addresstype))
    .map((row) => {
      const parts = row.display_name.split(",").map((s) => s.trim());
      const name = row.name || parts[0];
      return {
        name,
        point: [Number(row.lat), Number(row.lon)],
        kind: TYPE_LABELS[row.addresstype] || TYPE_LABELS[row.type] || "",
        where: parts.slice(1).filter((p) => p && p !== "България" && p !== name)[0] || "",
        source: "Nominatim",
      };
    });
}

/* Photon runs on the same OpenStreetMap data behind a different service.
   It is here because Nominatim refuses some data-centre traffic outright,
   and a tool that cannot find a village is useless. */
async function searchPhoton(query) {
  const url =
    "https://photon.komoot.io/api/" +
    `?q=${encodeURIComponent(query)}&limit=8&lang=default&bbox=22.3,41.2,28.7,44.2`;
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Photon ${response.status}`);
  const body = await response.json();

  return (body.features || [])
    .filter((f) => f.properties?.countrycode === "BG")
    .filter((f) => !ADMINISTRATIVE_TYPES.has(f.properties.osm_value))
    .map((f) => ({
      name: f.properties.name,
      point: [f.geometry.coordinates[1], f.geometry.coordinates[0]],
      kind: TYPE_LABELS[f.properties.osm_value] || "",
      where: f.properties.city || f.properties.county || "",
      source: "Photon",
    }));
}

/** One street arrives as several segments; keep the first of each. */
const SAME_PLACE_KM = 2;
const SAME_AS_TOWN_KM = 5;

function dedupe(fromList, against) {
  const kept = [];
  for (const place of fromList) {
    const duplicate =
      kept.some((k) => k.name === place.name && distanceKm(k.point, place.point) < SAME_PLACE_KM) ||
      against.some((k) => k.name === place.name && distanceKm(k.point, place.point) < SAME_AS_TOWN_KM);
    if (!duplicate) kept.push(place);
  }
  return kept;
}

/**
 * Candidate places for a typed query, best first.
 * Known towns come first because they are what people usually mean.
 * Throws only when every source failed, so the caller can say so.
 */
export async function findPlaces(query) {
  const cleaned = cleanQuery(query);
  const local = matchingTowns(cleaned);

  /* An empty answer counted as success, so the fallback never ran:
     Nominatim knows "Технически университет София" and not the same name
     with a dash, Photon the other way round, and the tool said it had
     never heard of the place. Nothing found is a reason to ask the next
     one, not a reason to stop. */
  const failures = [];
  for (const search of [searchNominatim, searchPhoton]) {
    try {
      const remote = await search(cleaned);
      /* An exact name from the table beats anything a search can offer;
         a partial one goes last, behind what the geocoders actually
         found, because "Паве" matching "Павел баня" is weaker evidence
         than a place genuinely called that. */
      const exact = local.filter((p) => p.exact);
      const partial = local.filter((p) => !p.exact);
      const found = exact
        .concat(dedupe(remote, local))
        .concat(partial)
        .slice(0, 8);
      if (found.length) return found;
    } catch (error) {
      failures.push(error.message);
    }
  }

  if (local.length) return local;
  throw new Error(`търсачките на места не отговориха (${failures.join("; ")})`);
}

/** The single best match, or null when nothing fits. */
export async function findPlace(query) {
  const places = await findPlaces(query);
  return places[0] || null;
}

/* 43.4125, 28.3583 — a plain pair, as a map's "copy coordinates" gives. */
const DECIMAL_PAIR = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
/* 43°24'45.0"N 28°21'30.0"E — what Google Maps shows and people paste. */
const DEGREES_PAIR = new RegExp(
  "^\\s*(\\d{1,3})[°\\s]+(\\d{1,2})['′\\s]+([\\d.]+)[\"″\\s]*([NSns])" +
  "[,\\s]+(\\d{1,3})[°\\s]+(\\d{1,2})['′\\s]+([\\d.]+)[\"″\\s]*([EWew])\\s*$"
);

/**
 * A written pair of coordinates, or null when the text is a name.
 *
 * Without this, "43.4125,28.3583" went to the place search, which found a
 * street called Каварна and answered with that — the right spot by luck
 * and the wrong name on the screen.
 */
export function parseCoordinates(text) {
  const decimal = DECIMAL_PAIR.exec(text);
  if (decimal) {
    const lat = Number(decimal[1]);
    const lon = Number(decimal[2]);
    return inRange(lat, lon) ? [lat, lon] : null;
  }

  const degrees = DEGREES_PAIR.exec(text);
  if (!degrees) return null;
  const toDecimal = (d, m, sec, hemisphere) => {
    const value = Number(d) + Number(m) / 60 + Number(sec) / 3600;
    return /[SsWw]/.test(hemisphere) ? -value : value;
  };
  const lat = toDecimal(degrees[1], degrees[2], degrees[3], degrees[4]);
  const lon = toDecimal(degrees[5], degrees[6], degrees[7], degrees[8]);
  return inRange(lat, lon) ? [lat, lon] : null;
}

function inRange(lat, lon) {
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

/**
 * What is at a point: the address, and the named thing standing on it.
 *
 * For the question that prompted this — sitting in a bar and wanting to
 * know what the place is — the useful answer is the name over the door
 * and the street, not coordinates. The reverse lookup returns the nearest
 * object, which inside a building is usually that building.
 */
export async function describePoint([lat, lon]) {
  const failures = [];
  for (const look of [reverseNominatim, reversePhoton]) {
    try {
      const found = await look(lat, lon);
      if (found) return found;
    } catch (error) {
      failures.push(error.message);
    }
  }
  throw new Error(`не разбрах какво има там (${failures.join("; ") || "няма отговор"})`);
}

/** The address, and what stands around it. */
export async function describeSpot(point) {
  const [there, around] = await Promise.all([
    describePoint(point),
    /* The address is the answer; the neighbours are a bonus, and a bonus
       that fails must not take the answer down with it. */
    /* ВРЕМЕННО: причината се връща, вместо да се глътне, докато разбера
       дали Overpass изобщо отговаря оттук. */
    nearbyPlaces(point).catch((error) => ({ failed: error.message })),
  ]);
  return Array.isArray(around)
    ? { ...there, nearby: around }
    : { ...there, nearby: [], nearbyFailed: around.failed };
}

async function reverseNominatim(lat, lon) {
  const url =
    "https://nominatim.openstreetmap.org/reverse" +
    `?format=jsonv2&zoom=18&accept-language=bg&lat=${lat}&lon=${lon}`;
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) throw new Error(`Nominatim ${response.status}`);
  const row = await response.json();
  if (!row || row.error) return null;

  const a = row.address || {};
  /* A house number without its street is "4, София" — worse than nothing,
     because it reads like an answer. */
  const street = a.road ? [a.road, a.house_number].filter(Boolean).join(" ") : "";
  const settlement = a.city || a.town || a.village || a.hamlet || a.municipality || "";
  return {
    name: row.name || "",
    kind: TYPE_LABELS[row.addresstype] || TYPE_LABELS[row.type] || "",
    street,
    settlement,
    region: a.state || "",
    point: [lat, lon],
    source: "Nominatim",
  };
}

async function reversePhoton(lat, lon) {
  const response = await fetch(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lon}`, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!response.ok) throw new Error(`Photon ${response.status}`);
  const data = await response.json();
  const f = data.features?.[0];
  if (!f) return null;
  const p = f.properties || {};
  return {
    name: p.name || "",
    kind: TYPE_LABELS[p.osm_value] || "",
    street: p.street ? [p.street, p.housenumber].filter(Boolean).join(" ") : "",
    settlement: p.city || p.town || p.village || p.district || "",
    region: p.state || "",
    point: [lat, lon],
    source: "Photon",
  };
}

/* Overpass answers "what named things stand within N metres", which is a
   different question from the reverse lookup's "what is the nearest
   address" — and it is the question someone sitting in a bar is asking.
   The data is the same OpenStreetMap, so this costs nothing. */
/* The main instance is often busy enough to time out; the mirrors answer
   the same query against the same data, so they are tried in turn. */
const OVERPASS_URLS = [
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass-api.de/api/interpreter",
];
const NEARBY_RADIUS_M = 80;
const NEARBY_LIMIT = 8;
/* Overpass is a shared service and sometimes slow. What is around is a
   nicety on top of the address, so it is given a short rope and dropped
   without complaint when it does not answer in time. */
const OVERPASS_TIMEOUT_MS = 10000;

const NEARBY_KINDS = {
  bar: "бар", pub: "кръчма", cafe: "кафене", restaurant: "ресторант",
  fast_food: "закусвалня", nightclub: "клуб", theatre: "театър",
  cinema: "кино", library: "библиотека", museum: "музей",
  place_of_worship: "храм", pharmacy: "аптека", hospital: "болница",
  school: "училище", university: "университет", bank: "банка",
  fuel: "бензиностанция", hotel: "хотел", attraction: "забележителност",
  viewpoint: "гледка", artwork: "паметник", bakery: "пекарна",
  supermarket: "магазин", marketplace: "пазар",
};

/** The named places standing within a short walk of a point. */
export async function nearbyPlaces([lat, lon]) {
  const query =
    `[out:json][timeout:20];(` +
    `node(around:${NEARBY_RADIUS_M},${lat},${lon})["name"]["amenity"];` +
    `node(around:${NEARBY_RADIUS_M},${lat},${lon})["name"]["tourism"];` +
    `way(around:${NEARBY_RADIUS_M},${lat},${lon})["name"]["amenity"];` +
    `);out center ${NEARBY_LIMIT * 3};`;

  let data = null;
  const failures = [];
  for (const url of OVERPASS_URLS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`${response.status}`);
      data = await response.json();
      break;
    } catch (error) {
      failures.push(`${new URL(url).host}: ${error.message}`);
    }
  }
  if (!data) throw new Error(failures.join("; "));

  const seen = new Set();
  const found = [];
  for (const element of data.elements || []) {
    const tags = element.tags || {};
    if (!tags.name || seen.has(tags.name)) continue;
    seen.add(tags.name);
    const type = tags.amenity || tags.tourism || "";
    found.push({ name: tags.name, kind: NEARBY_KINDS[type] || type });
    if (found.length === NEARBY_LIMIT) break;
  }
  return found;
}
