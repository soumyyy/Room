// Tuya devices over the LAN (TCP 6668), protocol 3.3 and 3.5, no cloud.
// Wire format follows tinytuya (jasonacox/tinytuya, core/), the reference
// implementation. Every call opens its own connection, does one job and
// closes it, so the Smart Life app and the phone app are never locked out.
// Calls to one device are queued so they never overlap.

import net from "node:net";
import crypto from "node:crypto";
import zlib from "node:zlib";

export const TUYA_PORT = 6668;

// Command numbers (tinytuya core/command_types.py).
export const CMD = {
  SESS_KEY_NEG_START: 3,
  SESS_KEY_NEG_RESP: 4,
  SESS_KEY_NEG_FINISH: 5,
  CONTROL: 7,
  STATUS: 8,
  HEART_BEAT: 9,
  DP_QUERY: 10,
  CONTROL_NEW: 13,
  DP_QUERY_NEW: 16,
};

// These commands are sent without the "3.x" + 12 zero bytes version header.
const NO_HEADER_CMDS = new Set([3, 4, 5, 9, 10, 16, 18, 64]);

const PREFIX_55AA = 0x000055aa;
const SUFFIX_55AA = 0x0000aa55;
const PREFIX_6699 = 0x00006699;
const SUFFIX_6699 = 0x00009966;
const MAX_FRAME = 64 * 1024;

/** An error with a short machine-readable code:
 *  timeout | refused | unreachable | closed | bad-key | device | protocol. */
export class TuyaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TuyaError";
    this.code = code;
  }
}

const versionHeader = (version) => Buffer.concat([Buffer.from(version, "latin1"), Buffer.alloc(12)]);

function ecb(key, data, decrypt) {
  const cipher = decrypt
    ? crypto.createDecipheriv("aes-128-ecb", key, null)
    : crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function gcmEncrypt(key, iv, plain, aad) {
  const cipher = crypto.createCipheriv("aes-128-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { ct, tag: cipher.getAuthTag() };
}

function gcmDecrypt(key, iv, ct, tag, aad) {
  const decipher = crypto.createDecipheriv("aes-128-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

/** 3.3 frame: prefix, seq, cmd, len | [retcode] payload | crc32, suffix. */
export function pack55aa({ seq, cmd, payload, retcode }) {
  const body = retcode === undefined ? payload : Buffer.concat([u32(retcode), payload]);
  const head = Buffer.alloc(16);
  head.writeUInt32BE(PREFIX_55AA, 0);
  head.writeUInt32BE(seq >>> 0, 4);
  head.writeUInt32BE(cmd, 8);
  head.writeUInt32BE(body.length + 8, 12);
  const data = Buffer.concat([head, body]);
  return Buffer.concat([data, u32(zlib.crc32(data)), u32(SUFFIX_55AA)]);
}

/** 3.5 frame: prefix, 0u16, seq, cmd, len | iv ct tag (AAD = header after prefix) | suffix. */
export function pack6699({ seq, cmd, payload, retcode, key, iv = crypto.randomBytes(12) }) {
  const plain = retcode === undefined ? payload : Buffer.concat([u32(retcode), payload]);
  const head = Buffer.alloc(18);
  head.writeUInt32BE(PREFIX_6699, 0);
  head.writeUInt16BE(0, 4);
  head.writeUInt32BE(seq >>> 0, 6);
  head.writeUInt32BE(cmd, 10);
  head.writeUInt32BE(12 + plain.length + 16, 14);
  const { ct, tag } = gcmEncrypt(key, iv, plain, head.subarray(4));
  return Buffer.concat([head, iv, ct, tag, u32(SUFFIX_6699)]);
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

/** Splits a byte stream into whole frames. Returns { frames, rest }. */
export function splitFrames(buffer) {
  const frames = [];
  for (;;) {
    let start = -1;
    for (let i = 0; i + 4 <= buffer.length; i++) {
      const word = buffer.readUInt32BE(i);
      if (word === PREFIX_55AA || word === PREFIX_6699) {
        start = i;
        break;
      }
    }
    if (start < 0) return { frames, rest: buffer.subarray(Math.max(0, buffer.length - 3)) };
    buffer = buffer.subarray(start);
    const is6699 = buffer.readUInt32BE(0) === PREFIX_6699;
    const headLen = is6699 ? 18 : 16;
    if (buffer.length < headLen) return { frames, rest: buffer };
    const len = buffer.readUInt32BE(is6699 ? 14 : 12);
    if (len > MAX_FRAME) throw new TuyaError("protocol", `frame claims ${len} bytes, stream is corrupt`);
    const total = headLen + len + (is6699 ? 4 : 0);
    if (buffer.length < total) return { frames, rest: buffer };
    frames.push(buffer.subarray(0, total));
    buffer = buffer.subarray(total);
  }
}

/** Parses one frame. `key` is needed to open 3.5 frames. `withRetcode` is true
 *  for frames sent by a device. Returns { seq, cmd, retcode, payload } where
 *  payload is still ECB-encrypted for 3.3 and already decrypted for 3.5. */
export function unpackFrame(frame, { key, withRetcode = true } = {}) {
  const prefix = frame.readUInt32BE(0);
  if (prefix === PREFIX_55AA) {
    const len = frame.readUInt32BE(12);
    if (len < 8 + (withRetcode ? 4 : 0)) throw new TuyaError("protocol", "frame too short");
    const end = 16 + len - 8;
    if (frame.readUInt32BE(end) !== zlib.crc32(frame.subarray(0, end)))
      throw new TuyaError("protocol", "frame checksum mismatch");
    const retcode = withRetcode ? frame.readUInt32BE(16) : undefined;
    return {
      seq: frame.readUInt32BE(4),
      cmd: frame.readUInt32BE(8),
      retcode,
      payload: frame.subarray(withRetcode ? 20 : 16, end),
    };
  }
  const head = frame.subarray(0, 18);
  const iv = frame.subarray(18, 30);
  const tag = frame.subarray(frame.length - 20, frame.length - 4);
  let plain;
  try {
    plain = gcmDecrypt(key, iv, frame.subarray(30, frame.length - 20), tag, head.subarray(4));
  } catch {
    throw new TuyaError("bad-key", "could not decrypt the device's reply (wrong localKey?)");
  }
  return {
    seq: frame.readUInt32BE(6),
    cmd: frame.readUInt32BE(10),
    retcode: withRetcode ? plain.readUInt32BE(0) : undefined,
    payload: withRetcode ? plain.subarray(4) : plain,
  };
}

/** One TCP connection to a device. Frames are read into an inbox; `next()`
 *  hands them out in order. */
class Session {
  constructor({ id, ip, port, key, version, deadline, log }) {
    Object.assign(this, { id, ip, port, version, deadline, log });
    this.realKey = key;
    this.key = key;
    this.seq = 1;
    this.inbox = [];
    this.waiter = null;
    this.failure = null;
    this.buffer = Buffer.alloc(0);
    this.phase = "connecting";
  }

  remaining() {
    return this.deadline - Date.now();
  }

  timeoutError() {
    return new TuyaError("timeout", `${this.ip} did not answer in time (${this.phase})`);
  }

  open() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.ip, port: this.port });
      this.socket = socket;
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(this.timeoutError());
      }, Math.max(1, this.remaining()));
      socket.once("connect", () => {
        clearTimeout(timer);
        this.phase = "connected";
        resolve();
      });
      socket.on("data", (chunk) => this.onData(chunk));
      socket.on("error", (error) => {
        clearTimeout(timer);
        const failure = socketError(error, this);
        this.fail(failure);
        reject(failure);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        this.fail(
          this.phase === "key negotiation"
            ? new TuyaError("bad-key", `${this.ip} dropped the session handshake (wrong localKey?)`)
            : new TuyaError("closed", `${this.ip} closed the connection (${this.phase}); check localKey and version`),
        );
        reject(this.failure);
      });
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    try {
      const { frames, rest } = splitFrames(this.buffer);
      this.buffer = rest;
      for (const frame of frames) {
        const message = this.decode(frame);
        this.log({ dir: "recv", cmd: message.cmd, retcode: message.retcode, data: message.data, text: message.data ? undefined : message.text.slice(0, 80) });
        this.push(message);
      }
    } catch (error) {
      this.fail(error);
      this.socket.destroy();
    }
  }

  push(message) {
    if (this.waiter) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve(message);
    } else this.inbox.push(message);
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    if (this.waiter) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(error);
    }
  }

  /** Next decoded message, or null if none arrives within `ms`. */
  next(ms = this.remaining()) {
    if (this.inbox.length) return Promise.resolve(this.inbox.shift());
    if (this.failure) return Promise.reject(this.failure);
    ms = Math.min(ms, this.remaining());
    if (ms <= 0) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve(null);
      }, ms);
      this.waiter = {
        resolve: (m) => (clearTimeout(timer), resolve(m)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      };
    });
  }

  /** Reads until `match(message)` returns something other than undefined. */
  async expect(match, ms = this.remaining()) {
    const until = Date.now() + ms;
    for (;;) {
      const message = await this.next(until - Date.now());
      if (!message) return undefined;
      const value = match(message);
      if (value !== undefined) return value;
    }
  }

  decode(frame) {
    const raw = unpackFrame(frame, { key: this.key, withRetcode: true });
    let payload = raw.payload;
    const header = Buffer.from(this.version, "latin1");
    if (this.version === "3.5") {
      if (payload.subarray(0, 3).equals(header)) payload = payload.subarray(15);
    } else if (payload.length) {
      if (payload.subarray(0, 3).equals(header)) payload = payload.subarray(15);
      try {
        payload = ecb(this.key, payload, true);
      } catch {
        throw new TuyaError("bad-key", `could not decrypt ${this.ip}'s reply (wrong localKey?)`);
      }
    }
    const message = { cmd: raw.cmd, seq: raw.seq, retcode: raw.retcode, raw: payload, data: null, text: "" };
    if (raw.cmd === CMD.SESS_KEY_NEG_RESP) return message;
    message.text = payload.toString("utf8");
    if (!message.text.startsWith("{") && /[\x00-\x08\x0e-\x1f�]/.test(message.text))
      throw new TuyaError("bad-key", `${this.ip} sent unreadable data (wrong localKey?)`);
    if (message.text.startsWith("{")) {
      try {
        message.data = JSON.parse(message.text);
      } catch {
        throw new TuyaError("bad-key", `${this.ip} sent unreadable data (wrong localKey?)`);
      }
    }
    return message;
  }

  send(cmd, body) {
    if (this.failure) throw this.failure;
    this.log({ dir: "send", cmd, data: Buffer.isBuffer(body) ? undefined : body });
    let payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8");
    let frame;
    if (this.version === "3.5") {
      if (!NO_HEADER_CMDS.has(cmd)) payload = Buffer.concat([versionHeader("3.5"), payload]);
      frame = pack6699({ seq: this.seq++, cmd, payload, key: this.key });
    } else {
      payload = ecb(this.key, payload, false);
      if (!NO_HEADER_CMDS.has(cmd)) payload = Buffer.concat([versionHeader(this.version), payload]);
      frame = pack55aa({ seq: this.seq++, cmd, payload });
    }
    this.socket.write(frame);
  }

  /** 3.5 session key negotiation (tinytuya XenonDevice._negotiate_session_key). */
  async negotiate() {
    this.phase = "key negotiation";
    const localNonce = crypto.randomBytes(16);
    this.send(CMD.SESS_KEY_NEG_START, localNonce);
    const reply = await this.expect((m) => (m.cmd === CMD.SESS_KEY_NEG_RESP ? m : undefined));
    if (!reply) throw this.timeoutError();
    const payload = reply.raw;
    if (payload.length < 48) throw new TuyaError("protocol", "session key reply too short");
    const remoteNonce = payload.subarray(0, 16);
    if (!payload.subarray(16, 48).equals(hmac(this.realKey, localNonce)))
      throw new TuyaError("bad-key", `${this.ip} failed the session handshake (wrong localKey?)`);
    this.send(CMD.SESS_KEY_NEG_FINISH, hmac(this.realKey, remoteNonce));
    const mixed = Buffer.from(localNonce.map((b, i) => b ^ remoteNonce[i]));
    this.key = gcmEncrypt(this.realKey, localNonce.subarray(0, 12), mixed).ct;
    this.phase = "connected";
  }

  /** Half-closes so the device sees the session end before the next queued
   *  call connects; gives up and destroys after a short wait. */
  close() {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.resolve();
    this.phase = "closing";
    return new Promise((resolve) => {
      const timer = setTimeout(() => socket.destroy(), 300);
      socket.once("close", () => (clearTimeout(timer), resolve()));
      socket.end();
    });
  }
}

function socketError(error, session) {
  const where = `${session.ip}:${session.port}`;
  if (error.code === "ECONNREFUSED")
    return new TuyaError("refused", `${where} refused the connection (not listening, or busy with another client)`);
  if (["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN"].includes(error.code))
    return new TuyaError("unreachable", `${where} is unreachable (${error.code})`);
  if (error.code === "ECONNRESET" && session.phase === "key negotiation")
    return new TuyaError("bad-key", `${session.ip} dropped the session handshake (wrong localKey?)`);
  if (error.code === "ECONNRESET")
    return new TuyaError("closed", `${where} reset the connection (${session.phase}); check localKey and version`);
  return new TuyaError("protocol", `${where}: ${error.message}`);
}

/** Pulls a dps map out of a decoded message (3.3: data.dps, 3.5: data.data.dps). */
function dpsOf(message) {
  const d = message?.data;
  if (!d) return undefined;
  if (d.dps && typeof d.dps === "object") return d.dps;
  if (d.data?.dps && typeof d.data.dps === "object") return d.data.dps;
  return undefined;
}

function checkDeviceError(message) {
  if (message.retcode && message.retcode !== 0 && !message.data && message.text && !/data unvalid/.test(message.text))
    throw new TuyaError("device", `device rejected the command: ${message.text}`);
}

// IR blaster (category wnykq), tinytuya Contrib/IRRemoteControlDevice.py.
// type "201": older firmware, JSON commands in DP 201, learned code in DP 202.
// type "1":   newer firmware, DP 1 = mode, DP 7 = code to send, learned code in DP 2.
const IR = {
  201: {
    mode: (mode) => ({ 201: JSON.stringify({ control: mode }) }),
    send: (code) => ({ 201: JSON.stringify({ control: "send_ir", head: "", key1: "1" + code, type: 0 }) }),
    learned: "202",
  },
  1: {
    mode: (mode) => ({ 1: mode }),
    send: (code) => ({ 1: "study_key", 7: code, 13: 0 }),
    learned: "2",
  },
};

export function createTuyaDevice({
  id,
  ip,
  localKey,
  version = "3.3",
  port = TUYA_PORT,
  timeoutMs = 4000,
  irType = "201",
  reportWaitMs = 1500,
  log = () => {},
}) {
  if (!id || !ip) throw new Error("tuya device needs id and ip");
  if (typeof localKey !== "string" || Buffer.byteLength(localKey, "latin1") !== 16)
    throw new Error("tuya localKey must be 16 characters");
  if (version !== "3.3" && version !== "3.5") throw new Error(`unsupported tuya version ${version}`);
  if (!IR[irType]) throw new Error(`unknown irType ${irType}`);
  const key = Buffer.from(localKey, "latin1");
  const ir = IR[irType];
  let tail = Promise.resolve();
  let closed = false;

  /** Runs `job(session)` on a fresh connection, after earlier calls finish. */
  function withSession(job, budgetMs = timeoutMs) {
    if (closed) return Promise.reject(new TuyaError("closed", `tuya device ${id} was closed`));
    const run = async () => {
      const session = new Session({ id, ip, port, key, version, log, deadline: Date.now() + budgetMs });
      try {
        await session.open();
        if (version === "3.5") await session.negotiate();
        return await job(session);
      } finally {
        await session.close();
      }
    };
    const result = tail.then(run, run);
    tail = result.catch(() => {});
    return result;
  }

  const query = (s) =>
    version === "3.5"
      ? s.send(CMD.DP_QUERY_NEW, {})
      : s.send(CMD.DP_QUERY, { gwId: id, devId: id, uid: id, t: String(Math.floor(Date.now() / 1000)) });

  const control = (s, dps) =>
    version === "3.5"
      ? s.send(CMD.CONTROL_NEW, { protocol: 5, t: Math.floor(Date.now() / 1000), data: { dps } })
      : s.send(CMD.CONTROL, { devId: id, uid: id, t: String(Math.floor(Date.now() / 1000)), dps });

  const ackCmd = version === "3.5" ? CMD.CONTROL_NEW : CMD.CONTROL;

  async function readStatus(s) {
    s.phase = "status";
    query(s);
    const reply = await s.expect((m) => {
      checkDeviceError(m);
      if (/data unvalid/.test(m.text)) return "device22";
      return dpsOf(m);
    });
    if (reply === undefined) throw s.timeoutError();
    if (reply !== "device22") return { ...reply };
    // "device22" firmware (22-char ids, like the IR blaster) rejects the plain
    // query and wants CONTROL_NEW with the DPs listed. Many such devices only
    // ack with an empty frame until a command has been sent, so an ack alone
    // means "reachable, nothing to report".
    s.send(CMD.CONTROL_NEW, { devId: id, uid: id, t: String(Math.floor(Date.now() / 1000)), dps: { 1: null } });
    let acked = false;
    const dps = await s.expect((m) => {
      if (m.cmd === CMD.CONTROL_NEW && !m.raw.length) acked = true;
      return dpsOf(m);
    }, Math.min(reportWaitMs, s.remaining()));
    if (dps) return { ...dps };
    if (acked) return {};
    throw s.timeoutError();
  }

  /** Sends dps and waits for the device's ack. */
  async function sendControl(s, dps) {
    s.phase = "control";
    control(s, dps);
    const reports = {};
    const acked = await s.expect((m) => {
      checkDeviceError(m);
      const got = dpsOf(m);
      if (got) Object.assign(reports, got);
      return m.cmd === ackCmd ? true : undefined;
    });
    if (!acked) throw s.timeoutError();
    return reports;
  }

  async function heartbeat(s) {
    s.phase = "heartbeat";
    s.send(CMD.HEART_BEAT, version === "3.5" ? {} : { gwId: id, devId: id });
    const ok = await s.expect((m) => (m.cmd === CMD.HEART_BEAT ? true : undefined));
    if (!ok) throw s.timeoutError();
  }

  return {
    id,
    ip,
    version,

    status: () => withSession(readStatus),

    heartbeat: () => withSession(async (s) => (await heartbeat(s), true)),

    /** Sets dps and returns the dps the device reports back. A device that
     *  only acks (no change to report) is read back with a query. */
    set(dps) {
      if (!dps || typeof dps !== "object" || !Object.keys(dps).length)
        return Promise.reject(new Error("set() needs a dps object"));
      return withSession(async (s) => {
        const reports = await sendControl(s, dps);
        const covered = () => Object.keys(dps).every((k) => k in reports);
        if (!covered()) {
          await s.expect((m) => {
            const got = dpsOf(m);
            if (got) Object.assign(reports, got);
            return covered() ? true : undefined;
          }, Math.min(reportWaitMs, s.remaining()));
        }
        if (!covered()) Object.assign(reports, await readStatus(s));
        return reports;
      });
    },

    irSend(code) {
      if (typeof code !== "string" || !code) return Promise.reject(new Error("irSend() needs a base64 code"));
      return withSession(async (s) => {
        await sendControl(s, ir.send(code));
        return true;
      });
    },

    /** Enters learn mode, waits for a code from a physical remote, and always
     *  leaves learn mode again. Rejects with code "timeout" if no code came. */
    irLearn({ timeoutMs: learnMs = 20000 } = {}) {
      return withSession(async (s) => {
        let code;
        let failure;
        try {
          await sendControl(s, ir.mode("study_exit"));
          await sendControl(s, ir.mode("study"));
          s.phase = "learning";
          const until = Date.now() + learnMs;
          while (code === undefined && Date.now() < until) {
            // Keep the connection alive; devices drop idle sockets.
            const slice = Math.min(10000, until - Date.now());
            code = await s.expect((m) => {
              const value = dpsOf(m)?.[ir.learned];
              return typeof value === "string" && value ? value : undefined;
            }, slice);
            if (code === undefined && Date.now() < until) s.send(CMD.HEART_BEAT, version === "3.5" ? {} : { gwId: id, devId: id });
          }
        } catch (error) {
          failure = error;
        }
        // Leave learn mode on this connection if it is still healthy, otherwise
        // on a fresh one.
        s.deadline = Math.max(s.deadline, Date.now() + timeoutMs);
        let exited = false;
        if (!s.failure) exited = await sendControl(s, ir.mode("study_exit")).then(() => true, () => false);
        if (!exited) {
          const retry = new Session({ id, ip, port, key, version, log, deadline: Date.now() + timeoutMs });
          try {
            await retry.open();
            if (version === "3.5") await retry.negotiate();
            await sendControl(retry, ir.mode("study_exit"));
          } catch (error) {
            failure ??= new TuyaError(error.code ?? "protocol", `could not leave learn mode: ${error.message}`);
          } finally {
            await retry.close();
          }
        }
        if (failure) throw failure;
        if (code === undefined) throw new TuyaError("timeout", `no IR code received within ${learnMs}ms`);
        return code;
      }, learnMs + 3 * timeoutMs);
    },

    close() {
      closed = true;
    },
  };
}
