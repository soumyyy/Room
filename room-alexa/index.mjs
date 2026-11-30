// AWS Lambda (Node 22) for the Room Alexa Smart Home skill.
//
// It holds no logic: it forwards Alexa's raw directive to the Room hub at POST ${ROOM_HUB_URL}/v2/alexa
// with the hub token, and returns the hub's JSON unchanged. The hub checks the user's Alexa token itself.
// When the hub cannot answer (network, timeout, non-2xx, bad JSON, missing config) the Lambda builds a
// valid Alexa ErrorResponse of type BRIDGE_UNREACHABLE from the incoming directive.

import { randomUUID } from "node:crypto";

const TIMEOUT_MS = 7000; // Alexa waits 8 s for a skill response.

export function bridgeUnreachable(event, message) {
  const header = event?.directive?.header ?? {};
  const endpointId = event?.directive?.endpoint?.endpointId;
  return {
    event: {
      header: {
        namespace: "Alexa",
        name: "ErrorResponse",
        messageId: randomUUID(),
        ...(header.correlationToken && { correlationToken: header.correlationToken }),
        payloadVersion: "3",
      },
      ...(endpointId && { endpoint: { endpointId } }),
      payload: { type: "BRIDGE_UNREACHABLE", message },
    },
  };
}

export async function handler(event) {
  const directive = event?.directive?.header;
  const label = `${directive?.namespace}.${directive?.name} ${event?.directive?.endpoint?.endpointId ?? ""}`.trim();
  const base = process.env.ROOM_HUB_URL;
  const token = process.env.ROOM_HUB_ALEXA_TOKEN;
  if (!base || !token) {
    console.error("ROOM_HUB_URL or ROOM_HUB_ALEXA_TOKEN is not set");
    return bridgeUnreachable(event, "The Room hub is not configured");
  }
  const began = Date.now();
  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}/v2/alexa`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`hub answered HTTP ${response.status}`);
    const body = await response.json();
    if (!body?.event?.header) throw new Error("hub answered without an Alexa event");
    console.log(`${label} → ${body.event.header.name}${body.event.payload?.type ? ` ${body.event.payload.type}` : ""} in ${Date.now() - began} ms`);
    return body;
  } catch (error) {
    console.error(`${label} failed after ${Date.now() - began} ms: ${error.message}`);
    return bridgeUnreachable(event, "The Room hub did not answer");
  }
}
