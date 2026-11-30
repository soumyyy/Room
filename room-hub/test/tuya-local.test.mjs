// End-to-end: real TCP, fake Tuya devices on localhost speaking 3.3 and 3.5.
// The device side is written here from the protocol notes (tinytuya), not
// from the client's helpers, so a framing bug cannot hide on both sides.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { once } from "node:events";
import { createTuyaDevice, TuyaError } from "../src/tuya-local.mjs";

const KEY = "0123456789abcdef";
const ID = "bf0123456789abcdefgh";

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
const ecb = (key, data, decrypt) => {
  const c = decrypt ? crypto.createDecipheriv("aes-128-ecb", key, null) : crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([c.update(data), c.final()]);
};

/** A fake device. Device frames carry a retcode; client frames do not. */
async function fakeDevice({ version = "3.3", key = KEY, dps = { 1: false, 2: true }, silent = false, ackOnly = false, learnCode = null } = {}) {
  const realKey = Buffer.from(key, "latin1");
  const device = { dps: { ...dps }, connections: 0, maxConcurrent: 0, open: 0, commands: [], irMode: null, irSent: [] };
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    device.connections += 1;
    device.open += 1;
    device.maxConcurrent = Math.max(device.maxConcurrent, device.open);
    let counted = true;
    const done = () => counted && ((counted = false), (device.open -= 1));
    socket.on("end", done);
    socket.on("close", () => (done(), sockets.delete(socket)));
    socket.on("error", () => {});
    if (silent) return;

    let sessionKey = null;
    let localNonce = null;
    let remoteNonce = null;
    let seq = 100;
    let buffer = Buffer.alloc(0);

    const send55 = (cmd, payload, retcode = 0) => {
      const body = Buffer.concat([u32(retcode), payload]);
      const head = Buffer.concat([u32(0x55aa), u32(seq++), u32(cmd), u32(body.length + 8)]);
      const data = Buffer.concat([head, body]);
      socket.write(Buffer.concat([data, u32(zlib.crc32(data)), u32(0xaa55)]));
    };
    const send66 = (cmd, payload, k = sessionKey) => {
      const plain = Buffer.concat([u32(0), payload]);
      const head = Buffer.concat([u32(0x6699), Buffer.alloc(2), u32(seq++), u32(cmd), u32(12 + plain.length + 16)]);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-128-gcm", k, iv);
      c.setAAD(head.subarray(4));
      const ct = Buffer.concat([c.update(plain), c.final()]);
      socket.write(Buffer.concat([head, iv, ct, c.getAuthTag(), u32(0x9966)]));
    };
    const header = Buffer.concat([Buffer.from(version), Buffer.alloc(12)]);
    const reply = (cmd, json, { withHeader = false } = {}) => {
      const text = json === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json));
      if (version === "3.5") return send66(cmd, withHeader && text.length ? Buffer.concat([header, text]) : text);
      if (!text.length) return send55(cmd, text);
      const enc = ecb(realKey, text, false);
      send55(cmd, withHeader ? Buffer.concat([header, enc]) : enc);
    };

    const handle = (cmd, body) => {
      device.commands.push(cmd);
      if (cmd === 9) return reply(9, null);
      if (cmd === 10 || cmd === 16) return reply(cmd, { dps: device.dps });
      if (cmd === 7 || cmd === 13) {
        const changes = version === "3.5" ? body.data.dps : body.dps;
        Object.assign(device.dps, changes);
        if (changes[201]) {
          const ir = JSON.parse(changes[201]);
          if (ir.control === "send_ir") device.irSent.push(ir.key1.slice(1));
          else device.irMode = ir.control;
        }
        reply(cmd, null); // ack
        if (!ackOnly) {
          const report = version === "3.5" ? { protocol: 4, t: 1, data: { dps: changes } } : { dps: changes, t: 1 };
          reply(8, report, { withHeader: true });
        }
        if (changes[201] && JSON.parse(changes[201]).control === "study" && learnCode)
          setTimeout(() => !socket.destroyed && reply(8, { dps: { 202: learnCode } }, { withHeader: true }), 100);
      }
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 16) {
        const is66 = buffer.readUInt32BE(0) === 0x6699;
        const total = is66 ? 18 + buffer.readUInt32BE(14) + 4 : 16 + buffer.readUInt32BE(12);
        if (buffer.length < total) return;
        const frame = buffer.subarray(0, total);
        buffer = buffer.subarray(total);
        if (!is66) {
          const cmd = frame.readUInt32BE(8);
          const end = total - 8;
          assert.equal(frame.readUInt32BE(end), zlib.crc32(frame.subarray(0, end)), "client crc");
          let payload = frame.subarray(16, end);
          if (payload.subarray(0, 3).toString() === version) payload = payload.subarray(15);
          let body;
          try {
            body = JSON.parse(ecb(realKey, payload, true).toString());
          } catch {
            // Like the real device: answer with something the client cannot read.
            send55(cmd, ecb(crypto.randomBytes(16), Buffer.from("data format error"), false), 1);
            continue;
          }
          handle(cmd, body);
          continue;
        }
        const head = frame.subarray(0, 18);
        const cmd = head.readUInt32BE(10);
        const k = cmd === 3 || cmd === 5 ? realKey : sessionKey;
        let plain;
        try {
          const d = crypto.createDecipheriv("aes-128-gcm", k, frame.subarray(18, 30));
          d.setAAD(head.subarray(4));
          d.setAuthTag(frame.subarray(total - 20, total - 4));
          plain = Buffer.concat([d.update(frame.subarray(30, total - 20)), d.final()]);
        } catch {
          socket.destroy(); // real 3.5 devices drop the connection
          return;
        }
        if (cmd === 3) {
          localNonce = plain;
          remoteNonce = crypto.randomBytes(16);
          send66(4, Buffer.concat([remoteNonce, hmac(realKey, localNonce)]), realKey);
        } else if (cmd === 5) {
          assert.deepEqual(plain, hmac(realKey, remoteNonce));
          const mixed = Buffer.from(localNonce.map((b, i) => b ^ remoteNonce[i]));
          const c = crypto.createCipheriv("aes-128-gcm", realKey, localNonce.subarray(0, 12));
          sessionKey = Buffer.concat([c.update(mixed), c.final()]);
        } else {
          if (plain.subarray(0, 3).toString() === "3.5") plain = plain.subarray(15);
          handle(cmd, JSON.parse(plain.toString()));
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    device,
    port: server.address().port,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

const connect = (fake, opts = {}) =>
  createTuyaDevice({ id: ID, ip: "127.0.0.1", port: fake.port, localKey: KEY, version: "3.3", timeoutMs: 1000, ...opts });

for (const version of ["3.3", "3.5"]) {
  test(`v${version}: status reads the dps map`, async () => {
    const fake = await fakeDevice({ version });
    try {
      assert.deepEqual(await connect(fake, { version }).status(), { 1: false, 2: true });
      assert.equal(fake.device.connections, 1);
    } finally {
      fake.close();
    }
  });

  test(`v${version}: set changes dps and returns what the device reports`, async () => {
    const fake = await fakeDevice({ version });
    try {
      const dev = connect(fake, { version });
      assert.deepEqual(await dev.set({ 1: true }), { 1: true });
      assert.equal(fake.device.dps[1], true);
      assert.deepEqual(await dev.status(), { 1: true, 2: true });
      assert.equal(fake.device.open, 0, "socket is closed after each call");
    } finally {
      fake.close();
    }
  });

  test(`v${version}: set falls back to a query when the device only acks`, async () => {
    const fake = await fakeDevice({ version, ackOnly: true });
    try {
      const dev = connect(fake, { version, reportWaitMs: 100 });
      assert.deepEqual(await dev.set({ 2: false }), { 1: false, 2: false });
      assert.deepEqual(fake.device.commands, version === "3.5" ? [13, 16] : [7, 10]);
    } finally {
      fake.close();
    }
  });

  test(`v${version}: wrong key is a clear bad-key error`, async () => {
    const fake = await fakeDevice({ version });
    try {
      const dev = connect(fake, { version, localKey: "fedcba9876543210" });
      await assert.rejects(dev.status(), (e) => e instanceof TuyaError && e.code === "bad-key" && /localKey/.test(e.message));
    } finally {
      fake.close();
    }
  });

  test(`v${version}: heartbeat round-trips`, async () => {
    const fake = await fakeDevice({ version });
    try {
      assert.equal(await connect(fake, { version }).heartbeat(), true);
    } finally {
      fake.close();
    }
  });
}

test("silent device times out with a clear error", async () => {
  const fake = await fakeDevice({ silent: true });
  try {
    const began = Date.now();
    await assert.rejects(connect(fake, { timeoutMs: 300 }).status(), (e) => e.code === "timeout" && /did not answer/.test(e.message));
    assert.ok(Date.now() - began < 1000);
  } finally {
    fake.close();
  }
});

test("closed port is reported as refused", async () => {
  const fake = await fakeDevice();
  fake.close();
  await assert.rejects(connect(fake).status(), (e) => e.code === "refused");
});

test("calls to one device are queued, one connection at a time, in order", async () => {
  for (const version of ["3.3", "3.5"]) {
    const fake = await fakeDevice({ version });
    try {
      const dev = connect(fake, { version });
      const results = await Promise.all([dev.set({ 1: true }), dev.status(), dev.set({ 1: false }), dev.status()]);
      assert.deepEqual(results, [{ 1: true }, { 1: true, 2: true }, { 1: false }, { 1: false, 2: true }]);
      assert.equal(fake.device.maxConcurrent, 1);
      assert.equal(fake.device.connections, 4);
    } finally {
      fake.close();
    }
  }
});

test("a failed call does not block the queue", async () => {
  const fake = await fakeDevice({ silent: true });
  const dev = connect(fake, { timeoutMs: 200 });
  const first = dev.status();
  const second = dev.status();
  await assert.rejects(first, (e) => e.code === "timeout");
  fake.close();
  await assert.rejects(second, (e) => e.code === "refused");
});

test("irSend puts the code in DP 201 send_ir JSON", async () => {
  const fake = await fakeDevice();
  try {
    assert.equal(await connect(fake).irSend("AbCd+/=="), true);
    assert.deepEqual(fake.device.irSent, ["AbCd+/=="]);
  } finally {
    fake.close();
  }
});

test("irLearn returns the learned code and leaves learn mode", async () => {
  const fake = await fakeDevice({ learnCode: "LEARNED==" });
  try {
    assert.equal(await connect(fake).irLearn({ timeoutMs: 2000 }), "LEARNED==");
    assert.equal(fake.device.irMode, "study_exit");
  } finally {
    fake.close();
  }
});

test("irLearn times out cleanly and still leaves learn mode", async () => {
  const fake = await fakeDevice();
  try {
    await assert.rejects(connect(fake).irLearn({ timeoutMs: 300 }), (e) => e.code === "timeout" && /no IR code/.test(e.message));
    assert.equal(fake.device.irMode, "study_exit");
  } finally {
    fake.close();
  }
});

test("rejects bad configuration early", () => {
  assert.throws(() => createTuyaDevice({ id: ID, ip: "127.0.0.1", localKey: "short" }), /16 characters/);
  assert.throws(() => createTuyaDevice({ id: ID, ip: "127.0.0.1", localKey: KEY, version: "3.4" }), /unsupported/);
});
