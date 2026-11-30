// Tuya cloud (OpenAPI) — fallback only. Ported from the Eclipse room-scheduler.
// Used when a LAN command fails, and for AC states that have no learned IR code yet.
// Needs an active Tuya IoT Core subscription; every call fails cleanly without one.

import { createHash, createHmac, randomUUID } from "node:crypto";

export const AC_MODES = ["cool", "heat", "auto", "fan", "dry"]; // Tuya IR AC mode index
export const AC_WINDS = ["auto", "low", "mid", "high"]; // Tuya IR AC fan index

export function createTuyaCloud({ clientId, clientSecret, baseUrl, infraredId, acRemoteId, nodeId, fetch: fetchImpl = fetch }) {
  if (!clientId || !clientSecret || !baseUrl) return null;
  if (!baseUrl.startsWith("https://")) throw new Error("Tuya API URL must use HTTPS");
  let token = "";
  let expires = 0;

  async function request(method, path, payload, authenticating = false, refreshed = false) {
    if (!authenticating && expires < Date.now() + 60_000) {
      const result = await request("GET", "/v1.0/token?grant_type=1", null, true);
      token = result.access_token;
      expires = Date.now() + result.expire_time * 1000;
    }
    const body = payload ? JSON.stringify(payload) : "";
    const t = String(Date.now());
    const nonce = randomUUID().replaceAll("-", "");
    const access = authenticating ? "" : token;
    const toSign = [method, createHash("sha256").update(body).digest("hex"), "", path].join("\n");
    const sign = createHmac("sha256", clientSecret)
      .update(clientId + access + t + nonce + toSign)
      .digest("hex")
      .toUpperCase();
    const response = await fetchImpl(baseUrl.replace(/\/$/, "") + path, {
      method,
      headers: {
        client_id: clientId,
        t,
        nonce,
        sign_method: "HMAC-SHA256",
        sign,
        ...(access ? { access_token: access } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json();
    if (!response.ok || !data.success) {
      if (!authenticating && !refreshed && ["1010", "1011"].includes(String(data.code))) {
        expires = 0;
        return request(method, path, payload, false, true);
      }
      throw new Error(`Tuya cloud: ${data.msg || `HTTP ${response.status}`}`);
    }
    return data.result;
  }

  return {
    /** Sends a full AC state through the cloud IR remote. */
    async acSend({ power, mode, temp, wind }) {
      await request("POST", `/v2.0/infrareds/${infraredId}/air-conditioners/${acRemoteId}/scenes/command`, {
        power: power ? 1 : 0,
        mode: AC_MODES.indexOf(mode),
        temp,
        wind: AC_WINDS.indexOf(wind),
      });
    },
    /** Switchboard DPS by code: { switch_1: bool, switch_2: bool }. */
    async switchRead() {
      const device = await request("GET", `/v1.0/devices/${nodeId}`);
      if (device.online === false) throw new Error("Tuya cloud: switchboard offline");
      return Object.fromEntries((device.status || []).map((dp) => [dp.code, dp.value]));
    },
    async switchSet(code, value) {
      const accepted = await request("POST", `/v1.0/devices/${nodeId}/commands`, { commands: [{ code, value }] });
      if (accepted !== true) throw new Error("Tuya cloud: switchboard command not accepted");
    },
  };
}
