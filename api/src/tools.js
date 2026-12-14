/**
 * What an assistant can ask Byway to do.
 *
 * Each tool declares its inputs for the model and returns text a person
 * can read aloud, plus the same facts as structured data.
 */

import { findPlaces, parseCoordinates, describePoint } from "./places.js";
import { findCorridors } from "./corridors.js";
import { locateWithGoogle } from "./routing.js";
import { findWalks } from "./walking.js";
import { distanceKm, inBulgaria } from "./geo.js";

const SOFIA_OFFSET_HOURS = 2; /* Bulgaria is UTC+2; summer time shifts the
                                 sun figures by an hour, which matters less
                                 than the hour of day the driver gives. */

/** "08:30", "2026-12-11T08:30" or nothing at all → a Date. */
function parseDeparture(text) {
  if (!text) return new Date();
  const timeOnly = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (timeOnly) {
    const now = new Date();
    const utcHour = Number(timeOnly[1]) - SOFIA_OFFSET_HOURS;
    return new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
      utcHour, Number(timeOnly[2])
    ));
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return new Date();
  return parsed;
}

/**
 * A place may arrive as words to look up, or as a point the caller already
 * resolved (the page knows where the phone is; there is nothing to search).
 */
/* Two finds of the same name further apart than this are two places, not
   one place located twice. */
const SAME_PLACE_KM = 25;
/* Somewhere to start a lookup from when nothing else is known yet. */
const BULGARIA_CENTRE = [42.75, 25.5];

async function resolve(value, label, options = {}) {
  if (value && typeof value === "object" && Number.isFinite(value.lat)) {
    return {
      name: value.name || label,
      point: [value.lat, value.lon],
      kind: value.kind || "",
      where: value.where || "",
      query: value.query || "",
    };
  }
  const text = String(value || "").trim();
  if (!text) throw new Error(`липсва ${label}`);

  const written = parseCoordinates(text);
  if (written) {
    return { name: `${written[0].toFixed(5)}, ${written[1].toFixed(5)}`, point: written,
             kind: "координати", where: "", query: "" };
  }

  /* OpenStreetMap is asked first and believed for what it is good at:
     settlements, streets, rivers, peaks — everything that comes back with
     a kind. A hit with no kind is some point of interest it happened to
     match, and there it is often wrong: "клуб Паве" came back as a
     nameplate on a street called Златовръх, two kilometres from the real
     door. Those go to Google, which knows the clubs and the bars. */
  let places = [];
  let osmFailure = null;
  try {
    places = await findPlaces(text);
  } catch (error) {
    osmFailure = error;
  }
  let found = places[0];

  /* A hit from the local table that only contains the typed text is a
     suggestion, not an answer, so it does not block the lookup below. */
  const trusted = found && found.kind && found.exact !== false;
  if (!trusted && options.googleKey) {
    try {
      const fromGoogle = await locateWithGoogle(text, options.anchor || BULGARIA_CENTRE, options.googleKey);
      if (fromGoogle && inBulgaria(fromGoogle.point)) return { ...fromGoogle, query: text };
    } catch {
      /* Google being unavailable is no reason to lose what the map knew. */
    }
  }

  if (!found) throw osmFailure || new Error(`не намерих „${text}“ в България`);

  /* Nothing trustworthy was found and Google could not place it either, so
     what is left is a guess: a point of interest that happened to match,
     or a town whose name merely contains what was typed. Twice now such a
     guess has sent a drive to the wrong place without a word — "Карадере"
     a hundred and fifty kilometres inland, "Паве" to Павел баня. Say what
     was found and let the person choose. */
  if (!trusted) {
    const candidates = places
      .slice(0, 3)
      .map((p) => `${p.name}${p.where ? ` (${p.where})` : ""} — ${p.point[0].toFixed(4)}, ${p.point[1].toFixed(4)}`);
    throw new Error(
      `не съм сигурен кое е „${text}“. Намерих: ${candidates.join("; ")}. ` +
      `Кажи кое от тях, или подай координати.`
    );
  }


  /* Two places of the same name, far apart, used to be settled by taking
     whichever the search listed first. "Карадере" is both a beach on the
     coast and a place near Shishkovitsa, 150 km inland, and the drive
     came back 170 km in the wrong direction without a word. Ask instead. */
  const twin = places
    .slice(1)
    .find((p) => p.name === found.name && distanceKm(p.point, found.point) > SAME_PLACE_KM);
  if (twin) {
    const where = (p) => (p.where ? `${p.where} (${p.point[0].toFixed(4)}, ${p.point[1].toFixed(4)})`
                                  : `${p.point[0].toFixed(4)}, ${p.point[1].toFixed(4)}`);
    throw new Error(
      `„${text}“ е на две места: ${where(found)} и ${where(twin)}. ` +
      `Кажи кое от двете, или подай координати.`
    );
  }

  found.query = text;
  return found;
}

function describePlace(place) {
  const detail = [place.kind, place.where].filter(Boolean).join(" · ");
  return detail ? `${place.name} (${detail})` : place.name;
}

function corridorTable(corridors) {
  const lines = corridors.map((c) => {
    const hours = Math.floor(c.minutes / 60);
    const minutes = String(c.minutes % 60).padStart(2, "0");
    const slower =
      c.minutesSlowerThanFastest === 0
        ? "най-бърз"
        : `+${c.minutesSlowerThanFastest} мин`;
    /* The small-road rows are timed by another router without traffic, so
       "+40 мин спрямо най-бързия" would compare two different clocks. */
    const against = c.smallRoads ? "по малки пътища" : slower;
    return (
      `• ${c.label} — ${hours}:${minutes} ч, ${c.km} км, ${against}; ` +
      `завои ${c.curvinessDegPerKm}°/км; слънце в очите ${c.sunInEyesPercent}% от пътя\n` +
      `  ${c.googleMapsUrl}`
    );
  });
  return lines.join("\n");
}

function walkTable(walks) {
  return walks
    .map((w) => {
      /* The first way is already called "най-пряко" by its label; saying
         it again in the comparison reads as a stutter. */
      const longer = w.minutesLongerThanShortest === 0
        ? ""
        : `, +${w.minutesLongerThanShortest} мин`;
      const climb = w.climbMetres === null ? "" : `; качване ${w.climbMetres} м`;
      return (
        `• ${w.label} — ${w.minutes} мин, ${w.km} км${longer}${climb}; ` +
        `слънце в очите ${w.sunInEyesPercent}% от пътя\n  ${w.googleMapsUrl}`
      );
    })
    .join("\n");
}

export const TOOLS = [
  {
    name: "find_corridors",
    title: "Сравни пътищата между две места",
    description:
      "Намира всички смислено различни пътища между две места в България и ги " +
      "сравнява по време, разстояние, криволичене и колко от карането ще е със " +
      "слънце в очите. Връща и готова връзка за навигация в Google Maps за всеки. " +
      "Числото за слънцето е сметнато от самата геометрия на пътя: за всяка " +
      "отсечка се взимат височината и азимутът на слънцето в часа, в който " +
      "колата минава оттам, и отсечката се брои за заслепяваща, когато слънцето " +
      "е между -1° и 15° над хоризонта и до 30° встрани от посоката на движение. " +
      "Ползвай това число както е дадено, вместо да го смяташ наново — иначе " +
      "един и същи път получава различни числа в различни разговори.",
    inputSchema: {
      type: "object",
      properties: {
        small_roads: {
          type: "boolean",
          description:
            "Да се потърсят и пътища по малките пътища и коловозите. Използвай го, " +
            "когато човекът иска черни пътища, селски път, или отива някъде, " +
            "докъдето асфалтът не стига — плаж, язовир, хижа. По подразбиране не. " +
            "Тези редове идват от друг маршрутизатор, без трафик, затова времената " +
            "им не се сравняват с останалите.",
        },
        from: {
          type: "string",
          description: "Откъде — град, село или адрес, например „Разград“ или „Пороище“.",
        },
        to: {
          type: "string",
          description: "Накъде — град, село или адрес, например „Каварна, Максим Горки 2“.",
        },
        through: {
          type: "string",
          description:
            "По желание: място, през което маршрутът трябва да мине — село, язовир, " +
            "проход. Този коридор се връща винаги, дори да прилича на друг.",
        },
        departure: {
          type: "string",
          description:
            "По желание: кога се тръгва, като „08:30“ или пълна дата и час. " +
            "Влияе само на сметката за слънцето. По подразбиране е сега.",
        },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "find_walk",
    title: "Намери пътищата пеша",
    description:
      "Намира различните начини да се стигне пеша от едно място до друго и ги " +
      "сравнява по време, разстояние, качване и слънце в очите. За разходка с " +
      "цел — до плажа, до скалите, до площада — не за пътуване с кола. " +
      "Използвай го, когато човекът каже „пеш“, „на крак“, „разходка“, или " +
      "когато разстоянието е такова, че колата няма смисъл. " +
      "Връща и връзка, която отваря Google Maps в пешеходен режим. " +
      "Кръгова разходка (излизане и връщане на същото място) още не може — " +
      "кажи го, ако поискат такава.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Откъде — адрес, място или забележителност." },
        to: {
          type: "string",
          description:
            "Накъде — адрес, място или забележителност, например „Тюленово“ " +
            "или „Каварна, Максим Горки 2“.",
        },
        departure: {
          type: "string",
          description:
            "Кога се тръгва, „08:30“ или пълна дата и час. Влияе само на " +
            "сметката за слънцето. По подразбиране е сега.",
        },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "what_is_here",
    title: "Какво има на тези координати",
    description:
      "Казва какво се намира на дадени координати — улица, номер, населено " +
      "място. За когато човекът прати координати или сподели местоположението " +
      "си и пита какво е това място, къде се намира, или иска да тръгне " +
      "оттам. Приема и записани градуси с минути и секунди. Връща адреса от " +
      "картата. Връща адреса, не името на заведението.",
    inputSchema: {
      type: "object",
      properties: {
        at: {
          type: "string",
          description:
            "Координатите, като „43.4125, 28.3583“ или „43°24'45.0\"N 28°21'30.0\"E“.",
        },
      },
      required: ["at"],
    },
  },
  {
    name: "find_place",
    title: "Провери как се разбира дадено място",
    description:
      "Търси място в България по име или адрес и показва какво е намерено — град, " +
      "село, улица, язовир — с координатите. Полезно, когато името е двусмислено.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Име или адрес за проверка." },
      },
      required: ["query"],
    },
  },
];

/** Resolve the places, then compare the ways between them. */
async function plan({ from, to, through, departure, small_roads: smallRoads }, context = {}) {
  const googleKey = context.googleKey || null;
  const origin = await resolve(from, "откъде", { googleKey });
  /* The place already found anchors the next lookup, so Google is asked
     for a short route rather than one across the country. */
  const destination = await resolve(to, "накъде", { googleKey, anchor: origin.point });
  const waypoint = through
    ? await resolve(through, "през", { googleKey, anchor: origin.point })
    : null;

  const corridors = await findCorridors({
    from: origin,
    to: destination,
    through: waypoint,
    departure: parseDeparture(departure),
    googleKey,
    smallRoads: Boolean(smallRoads),
  });
  return { from: origin, to: destination, through: waypoint, corridors };
}

const HANDLERS = {
  async find_corridors(args, context = {}) {
    const { from: origin, to: destination, through: waypoint, corridors } =
      await plan(args, context);

    /* The lines are for drawing a map; an assistant needs only the
       figures, and the geometry would be thousands of numbers. */
    const withoutGeometry = corridors.map(({ points, ...rest }) => rest);

    const heading =
      `От ${describePlace(origin)} до ${describePlace(destination)}` +
      (waypoint ? `, през ${describePlace(waypoint)}` : "") +
      ` — ${corridors.length} различни пътя:`;
    /* The assistant on the other end will otherwise recompute the sun from
       the route geometry and quote a different figure for the same road,
       so say what the number means where the answer itself can be read. */
    const note = corridors[0]?.source
      ? `\n\nВремената са от: ${corridors[0].source}. „Слънце в очите“ е делът ` +
        `от карането със слънце между -1° и 15° над хоризонта и до 30° встрани ` +
        `от посоката на движение.`
      : "";

    return {
      text: `${heading}\n\n${corridorTable(corridors)}${note}`,
      data: { from: origin, to: destination, through: waypoint, corridors: withoutGeometry },
    };
  },

  async find_walk(args, context = {}) {
    const googleKey = context.googleKey || null;
    const from = await resolve(args.from, "откъде", { googleKey });
    const to = await resolve(args.to, "накъде", { googleKey, anchor: from.point });
    const walks = await findWalks({ from, to, departure: parseDeparture(args.departure) });

    /* The lines are for drawing a map; an assistant needs only the figures. */
    const withoutGeometry = walks.map(({ points, ...rest }) => rest);
    const heading =
      `Пеша от ${describePlace(from)} до ${describePlace(to)} — ` +
      `${walks.length === 1 ? "един начин" : `${walks.length} различни начина`}:`;
    const note =
      "\n\nВремената са за спокойно вървене. „Слънце в очите“ е делът от " +
      "вървенето със слънце между -1° и 15° над хоризонта и до 30° встрани " +
      "от посоката.";

    return {
      text: `${heading}\n${walkTable(walks)}${note}`,
      data: { from, to, walks: withoutGeometry },
    };
  },

  async what_is_here({ at }, _context = {}) {
    const point = parseCoordinates(String(at || "").trim());
    if (!point) throw new Error(`„${at}“ не прилича на координати`);
    if (!inBulgaria(point)) throw new Error("тези координати не са в България");

    const there = await describePoint(point);
    const parts = [there.name, there.street, there.settlement, there.region].filter(Boolean);
    return {
      text: parts.length
        ? `На ${point[0].toFixed(5)}, ${point[1].toFixed(5)} е: ${parts.join(", ")}.`
        : `На ${point[0].toFixed(5)}, ${point[1].toFixed(5)} картата не дава адрес.`,
      data: there,
    };
  },

  async find_place({ query }, _context = {}) {
    const places = await findPlaces(query);
    if (!places.length) return { text: `Не намерих „${query}“.`, data: { places: [] } };
    const lines = places.map(
      (p) => `• ${describePlace(p)} — ${p.point[0].toFixed(4)}, ${p.point[1].toFixed(4)}`
    );
    return { text: `За „${query}“ намерих:\n${lines.join("\n")}`, data: { places } };
  },
};

/** Run a tool by name. Errors come back as text, not as a crash. */
export async function callTool(name, args, context = {}) {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`няма такъв инструмент: ${name}`);
  return handler(args || {}, context);
}

/* The page draws a map, so it keeps the lines. */
export async function corridorsForPage(args, context = {}) {
  return plan(args, context);
}

/** The same for the page, on foot. */
export async function walksForPage({ from, to, departure }, context = {}) {
  const googleKey = context.googleKey || null;
  const origin = await resolve(from, "откъде", { googleKey });
  const destination = await resolve(to, "накъде", { googleKey, anchor: origin.point });
  const walks = await findWalks({
    from: origin,
    to: destination,
    departure: parseDeparture(departure),
  });
  return { from: origin, to: destination, walks };
}
