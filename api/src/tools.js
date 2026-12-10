/**
 * What an assistant can ask Byway to do.
 *
 * Each tool declares its inputs for the model and returns text a person
 * can read aloud, plus the same facts as structured data.
 */

import { findPlace, findPlaces } from "./places.js";
import { findCorridors } from "./corridors.js";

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
    return (
      `• ${c.label} — ${hours}:${minutes} ч, ${c.km} км, ${slower}; ` +
      `завои ${c.curvinessDegPerKm}°/км; слънце в очите ${c.sunInEyesPercent}% от пътя\n` +
      `  ${c.googleMapsUrl}`
    );
  });
  return lines.join("\n");
}

export const TOOLS = [
  {
    name: "find_corridors",
    title: "Сравни пътищата между две места",
    description:
      "Намира всички смислено различни пътища между две места в България и ги " +
      "сравнява по време, разстояние, криволичене и колко от карането ще е със " +
      "слънце в очите. Връща и готова връзка за навигация в Google Maps за всеки. " +
      "Времената са без трафик и служат за сравнение помежду им, не като прогноза " +
      "за час на пристигане.",
    inputSchema: {
      type: "object",
      properties: {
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

const HANDLERS = {
  async find_corridors({ from, to, through, departure }) {
    const origin = await findPlace(from);
    if (!origin) throw new Error(`не намерих „${from}“`);
    const destination = await findPlace(to);
    if (!destination) throw new Error(`не намерих „${to}“`);
    destination.query = to; /* keep the words for Google, house number and all */

    let waypoint = null;
    if (through) {
      waypoint = await findPlace(through);
      if (!waypoint) throw new Error(`не намерих „${through}“`);
    }

    const when = parseDeparture(departure);
    const corridors = await findCorridors({
      from: origin,
      to: destination,
      through: waypoint,
      departure: when,
    });

    const heading =
      `От ${describePlace(origin)} до ${describePlace(destination)}` +
      (waypoint ? `, през ${describePlace(waypoint)}` : "") +
      ` — ${corridors.length} различни пътя:`;

    return {
      text: `${heading}\n\n${corridorTable(corridors)}`,
      data: { from: origin, to: destination, through: waypoint, corridors },
    };
  },

  async find_place({ query }) {
    const places = await findPlaces(query);
    if (!places.length) return { text: `Не намерих „${query}“.`, data: { places: [] } };
    const lines = places.map(
      (p) => `• ${describePlace(p)} — ${p.point[0].toFixed(4)}, ${p.point[1].toFixed(4)}`
    );
    return { text: `За „${query}“ намерих:\n${lines.join("\n")}`, data: { places } };
  },
};

/** Run a tool by name. Errors come back as text, not as a crash. */
export async function callTool(name, args) {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`няма такъв инструмент: ${name}`);
  return handler(args || {});
}
