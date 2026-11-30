// The forwarder against a local HTTP server standing in for the hub.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { handler } from "../index.mjs";

const HUB_TOKEN = "h".repeat(32);

const directive = {
  directive: {
    header: {
      namespace: "Alexa.PowerController",
      name: "TurnOn",
      payloadVersion: "3",
      messageId: "1bd5d003-31b9-476f-ad03-71d471922820",
      correlationToken: "dFMb0z+PgpgdDmluhJ1LddFvSqZ/jCc8ptlAKulUj90jSqg==",
    },
    endpoint: { scope: { type: "BearerToken", token: "Atza|token" }, endpointId: "tube", cookie: {} },
    payload: {},
  },
};

async function fakeHub(answer) {
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ method: request.method, url: request.url, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    await answer(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.ROOM_HUB_URL = `http://127.0.0.1:${server.address().port}/`;
  process.env.ROOM_HUB_ALEXA_TOKEN = HUB_TOKEN;
  return { seen, close: () => (server.closeAllConnections(), server.close()) };
}

function assertBridgeUnreachable(result) {
  assert.equal(result.event.header.namespace, "Alexa");
  assert.equal(result.event.header.name, "ErrorResponse");
  assert.equal(result.event.header.payloadVersion, "3");
  assert.equal(result.event.header.correlationToken, directive.directive.header.correlationToken);
  assert.match(result.event.header.messageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.event.endpoint, { endpointId: "tube" });
  assert.equal(result.event.payload.type, "BRIDGE_UNREACHABLE");
}

test("forwards the raw directive with the hub token and returns the hub's body unchanged", async () => {
  const answer = { event: { header: { namespace: "Alexa", name: "Response", payloadVersion: "3", messageId: "x" }, payload: {} }, context: { properties: [] } };
  const hub = await fakeHub((response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)));
  const result = await handler(directive);
  assert.deepEqual(result, answer);
  assert.deepEqual(hub.seen, [{ method: "POST", url: "/v2/alexa", auth: `Bearer ${HUB_TOKEN}`, body: directive }]);
  hub.close();
});

test("a hub error status becomes BRIDGE_UNREACHABLE", async () => {
  const hub = await fakeHub((response) => response.writeHead(401).end("{}"));
  assertBridgeUnreachable(await handler(directive));
  hub.close();
});

test("a body that is not an Alexa event becomes BRIDGE_UNREACHABLE", async () => {
  const hub = await fakeHub((response) => response.writeHead(200).end("not json"));
  assertBridgeUnreachable(await handler(directive));
  hub.close();
});

test("a hub that never answers times out into BRIDGE_UNREACHABLE", { timeout: 15_000 }, async () => {
  const hub = await fakeHub(() => {});
  const began = Date.now();
  assertBridgeUnreachable(await handler(directive));
  const elapsed = Date.now() - began;
  assert.ok(elapsed >= 6500 && elapsed < 9000, `took ${elapsed} ms`);
  hub.close();
});

test("a refused connection or missing configuration becomes BRIDGE_UNREACHABLE", async () => {
  process.env.ROOM_HUB_URL = "http://127.0.0.1:1";
  assertBridgeUnreachable(await handler(directive));
  delete process.env.ROOM_HUB_URL;
  assertBridgeUnreachable(await handler(directive));
  // Discovery has no endpoint or correlation token; the error must not invent them.
  const discover = await handler({ directive: { header: { namespace: "Alexa.Discovery", name: "Discover", payloadVersion: "3", messageId: "m" }, payload: {} } });
  assert.equal(discover.event.endpoint, undefined);
  assert.equal(discover.event.header.correlationToken, undefined);
});
