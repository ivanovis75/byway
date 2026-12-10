/**
 * The Model Context Protocol, as much of it as a tools-only server needs.
 *
 * The protocol changed shape over 2025–2026: revision 2026-07-28 dropped
 * the initialize/initialized handshake and carries the version in each
 * request instead, while older clients still open with initialize. Both
 * are answered here, because which one arrives depends on the assistant
 * and we do not control that.
 */

import { TOOLS, callTool } from "./tools.js";

const SERVER_INFO = { name: "byway", title: "Byway", version: "1.0.0" };

/* Newest first — the first entry is what we answer with when a client
   asks for something we do not know. */
const SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];

const CAPABILITIES = { tools: { listChanged: false } };

const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INTERNAL_ERROR = -32603;

function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}

function failure(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function negotiateVersion(requested) {
  return SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
}

/**
 * Handle one JSON-RPC message.
 * Returns the reply, or null for a notification, which gets no reply.
 */
export async function handleMessage(message, context = {}) {
  const { id, method, params } = message || {};

  /* Notifications carry no id and expect nothing back. */
  if (id === undefined || id === null) return null;

  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: negotiateVersion(params?.protocolVersion),
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      });

    case "server/discover":
      return result(id, {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      });

    case "ping":
      return result(id, {});

    case "tools/list":
      return result(id, { tools: TOOLS });

    case "tools/call": {
      const name = params?.name;
      try {
        const { text, data } = await callTool(name, params?.arguments, context);
        return result(id, {
          content: [{ type: "text", text }],
          structuredContent: data,
          isError: false,
        });
      } catch (error) {
        /* A tool that fails is not a broken protocol: hand the model the
           reason in words so it can tell the person or try differently. */
        return result(id, {
          content: [{ type: "text", text: `Не се получи: ${error.message}` }],
          isError: true,
        });
      }
    }

    default:
      return failure(id, JSONRPC_METHOD_NOT_FOUND, `непознат метод: ${method}`);
  }
}

/** Handle a whole request body, which older clients may send as a batch. */
export async function handleBody(body, context = {}) {
  if (Array.isArray(body)) {
    const replies = [];
    for (const message of body) {
      const reply = await handleMessage(message, context);
      if (reply) replies.push(reply);
    }
    return replies.length ? replies : null;
  }
  return handleMessage(body, context);
}

export { JSONRPC_INTERNAL_ERROR, failure };
