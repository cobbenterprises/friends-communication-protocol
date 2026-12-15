// Seals and opens messages (../PROTOCOL.md, section 4). Node built-ins only. No outside expert has reviewed this design.
import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify,
} from "node:crypto";

const enc = (b) => Buffer.from(b).toString("base64url");
const dec = (s, what) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error(`${what} isn't base64url`);
  return Buffer.from(s, "base64url");
};
export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// The group's label goes first in every header (PROTOCOL § 4). Every member of a group uses the same one, or they
// can't read each other. "fcp-1" unless the group agrees on another; pass it as `label`.
export const LABEL = "fcp-1";
const head = (o, label) => {
  if (typeof label !== "string" || !/^[\x21-\x7e]{1,64}$/.test(label)) throw new Error("the label must be 1 to 64 plain characters, no spaces");
  return Buffer.from(JSON.stringify([label, o.v, o.id, o.from, o.to, o.epk, o.nonce]));
};
const aesKey = (shared, h) => Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), h, 32));
const signed = (h, ct) => Buffer.concat([h, Buffer.from("\n" + ct, "ascii")]);

export function makeKeys() {
  const s = generateKeyPairSync("ed25519"), b = generateKeyPairSync("x25519");
  return { priv: { sign: s.privateKey, box: b.privateKey }, pub: { sign: s.publicKey, box: b.publicKey } };
}

/** Returns the `sealed` text. Save it, and resend exactly that text on every retry. */
export function seal(message, keys, peerPub, label = LABEL) {
  const one = generateKeyPairSync("x25519");
  const o = {
    v: "0.1", id: message.id, from: message.from, to: message.to,
    epk: enc(one.publicKey.export({ type: "spki", format: "der" })), nonce: enc(randomBytes(12)),
  };
  const h = head(o, label);
  const c = createCipheriv("aes-256-gcm", aesKey(diffieHellman({ privateKey: one.privateKey, publicKey: peerPub.box }), h), dec(o.nonce, "nonce"));
  c.setAAD(h);
  o.ct = enc(Buffer.concat([c.update(JSON.stringify(message), "utf8"), c.final(), c.getAuthTag()]));
  o.sig = enc(sign(null, signed(h, o.ct), keys.priv.sign));
  return JSON.stringify(o);
}

/** Opens a relay `msg` frame, or throws. `peerPub` is the saved key, never one that arrived in a message. */
export function open(frame, self, peer, keys, peerPub, label = LABEL) {
  const o = JSON.parse(frame.sealed);
  if (!o || typeof o !== "object") throw new Error("sealed isn't an object");
  if (o.id !== frame.id || o.from !== frame.from) throw new Error("the relay's id or from doesn't match the sealed copy");
  if (o.v !== "0.1" || o.from !== peer || o.to !== self) throw new Error("wrong version, sender or recipient");
  for (const k of ["id", "epk", "nonce", "ct", "sig"]) if (typeof o[k] !== "string") throw new Error(`${k} is missing`);
  const h = head(o, label);
  if (!verify(null, signed(h, o.ct), peerPub.sign, dec(o.sig, "sig"))) throw new Error("bad signature");
  const nonce = dec(o.nonce, "nonce"), raw = dec(o.ct, "ct");
  if (nonce.length !== 12 || raw.length < 17) throw new Error("nonce or ct is the wrong length");
  const epk = createPublicKey({ key: dec(o.epk, "epk"), type: "spki", format: "der" });
  if (epk.asymmetricKeyType !== "x25519") throw new Error("epk isn't an X25519 key");
  const d = createDecipheriv("aes-256-gcm", aesKey(diffieHellman({ privateKey: keys.priv.box, publicKey: epk }), h), nonce, { authTagLength: 16 });
  d.setAAD(h);
  d.setAuthTag(raw.subarray(-16));
  const m = JSON.parse(Buffer.concat([d.update(raw.subarray(0, -16)), d.final()]).toString("utf8"));
  if (!m || m.id !== o.id || m.from !== o.from || m.to !== o.to) throw new Error("the inside and outside don't match");
  return m;
}
