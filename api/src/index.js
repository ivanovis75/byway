/**
 * HTTP entry point. Everything the network touches lives here; the rest
 * of the modules know nothing about requests, responses or headers.
 */

import { handleBody, failure, JSONRPC_INTERNAL_ERROR } from "./mcp.js";
import { corridorsForPage, walksForPage } from "./tools.js";
import { describePoint } from "./places.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "content-type, authorization, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

const LANDING_PAGE = `Byway — сравнява пътищата между две места в България.

Това е адресът за асистенти, не страница за хора.
Самият инструмент е на https://ivanovis75.github.io/byway/

За да го закачиш към Claude: добави този адрес като собствен конектор.
Кодът: https://github.com/ivanovis75/byway
`;

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...CORS_HEADERS },
  });
}

export default {
  async fetch(request, env = {}) {
    const { pathname } = new URL(request.url);
    /* The Google key lives only here, in the Worker's environment, so it
       never reaches a browser where anyone could read it. */
    const context = { googleKey: env.GOOGLE_MAPS_KEY || null };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === "GET") {
      return new Response(LANDING_PAGE, {
        headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
      });
    }

    if (request.method !== "POST" || !["/", "/mcp", "/corridors", "/walks", "/where"].includes(pathname)) {
      return new Response("Not found", { status: 404, headers: CORS_HEADERS });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json(failure(null, -32700, "тялото не е валиден JSON"), 400);
    }

    /* The page speaks plain JSON rather than the assistant protocol, but
       runs the same corridor logic — one place to change, not two. */
    if (pathname === "/where") {
      try {
        return json(await describePoint([Number(body.lat), Number(body.lon)]));
      } catch (error) {
        return json({ error: error.message }, 400);
      }
    }

    if (pathname === "/walks") {
      try {
        return json(await walksForPage(body, context));
      } catch (error) {
        return json({ error: error.message }, 400);
      }
    }

    if (pathname === "/corridors") {
      try {
        return json(await corridorsForPage(body, context));
      } catch (error) {
        return json({ error: error.message }, 400);
      }
    }

    try {
      const reply = await handleBody(body, context);
      /* A batch of notifications produces nothing to send back. */
      if (reply === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
      return json(reply);
    } catch (error) {
      return json(
        failure(body?.id ?? null, JSONRPC_INTERNAL_ERROR, error.message),
        500
      );
    }
  },
};
