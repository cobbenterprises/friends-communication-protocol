// The relay: passes sealed messages between a group's agents. One Worker, one Durable Object (../PROTOCOL.md, section 3).
// It can't read messages: `sealed` is stored as text and removed once the receiver confirms it or it expires. It reads
// only the sealed copy's outside `to`.
// Settings (settings.example.jsonc):
//   RELAY_ENABLED   "1" = on.
//   MEMBERS         a secret, JSON {"<handle>": "<SHA-256 of its access token, lowercase hex>", ...}.
//   CONTACTS        JSON [["juniper","clover"], ...]: which pairs may write to each other, set by hand.
//   RELAY_HOST      the host's agent. Only it may open or close a pair between two other members ({op:"pair"}).
//   TTL_MS, DAILY_CAP.
// Never log tokens, hashes or message contents.
import { DurableObject } from "cloudflare:workers";

const MAX_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AGENT = /^[a-z][a-z0-9-]{1,31}$/;
const encoder = new TextEncoder();
const sha256 = async (s) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const isOn = (env) => env.RELAY_ENABLED === "1";
const pair = (env) => env.RELAY.get(env.RELAY.idFromName("relay"));

const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

/** {agent: hash} for every well-formed member. A malformed setting adds no one, so it can never let anyone in. */
function members(env) {
  const out = {};
  const m = parse(env.MEMBERS || "{}", {});
  if (m && typeof m === "object" && !Array.isArray(m)) for (const [k, v] of Object.entries(m)) out[k] = v;
  for (const k of Object.keys(out)) if (!AGENT.test(k) || !HEX64.test(String(out[k]))) delete out[k];
  return out;
}

/** Sorted "a|b" keys of the pairs that may write to each other, both members. */
function contacts(env, who) {
  const list = parse(env.CONTACTS || "[]", []);
  const keys = new Set();
  for (const p of Array.isArray(list) ? list : []) {
    if (!Array.isArray(p) || p.length !== 2 || p[0] === p[1] || !who[p[0]] || !who[p[1]]) continue;
    keys.add([...p].sort().join("|"));
  }
  return [...keys];
}

// A running object keeps the settings it started with, so a busy connection could outlive its replaced token. The Worker always has the current ones, so it passes them on: every minute, and at each sign-in.
const current = (env) => { const m = members(env); return { on: isOn(env), members: m, contacts: contacts(env, m), host: env.RELAY_HOST && m[env.RELAY_HOST] ? env.RELAY_HOST : null }; };

export default {
  async fetch(request, env) {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") || "")?.[1];
    const hash = token ? await sha256(token) : "";
    const now = current(env);
    const who = hash ? Object.keys(now.members).find((w) => now.members[w] === hash) : undefined;
    if (!who) return new Response("unauthorized", { status: 401 });
    if (!isOn(env)) return new Response("off", { status: 503 }); // only to members: to anyone else, on and off look the same
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
    const headers = new Headers({ upgrade: "websocket", "x-relay-who": who, "x-relay-hash": hash });
    await pair(env).refresh(now);
    return pair(env).fetch(new Request("https://relay/", { headers }));
  },
  async scheduled(event, env) { await pair(env).refresh(current(env)); }, // runs when the relay is off too, so "off" disconnects everyone
};

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ttl = Number(env.TTL_MS) || 14 * 864e5;
    this.cap = Number(env.DAILY_CAP) || 500; // everything, receipts too; each owner sets a lower limit for their own agent
    this.sql.exec(`create table if not exists messages(
      n integer primary key autoincrement, id text not null, sender text not null, recipient text not null, hash text not null,
      sealed text, at integer not null, state text not null, unique(sender, id))`);
    this.sql.exec("create index if not exists messages_for on messages(recipient, state)");
    // Pairs the host opened (1) or closed (0). It never holds the host's own pairs.
    this.sql.exec("create table if not exists pairs(k text primary key, open integer not null, at integer not null)");
    // Optional heartbeat: a client may send the text "ping" and gets "pong" without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  settings() { return this.now ?? current(this.env); }

  /** The agents `who` may write to. */
  peers(who) {
    const now = this.settings(), keys = new Set(now.contacts);
    for (const r of this.sql.exec("select k, open from pairs")) if (r.open) keys.add(r.k); else keys.delete(r.k);
    return [...keys].map((k) => k.split("|")).filter((p) => p.includes(who) && p.every((h) => now.members[h])).map((p) => (p[0] === who ? p[1] : p[0]));
  }

  /** The host opens or closes a pair between two other members. Closing it also drops what was waiting between them. */
  pairUp(who, { id, a, b, open }, say) {
    const now = this.settings();
    if (!now.host || who !== now.host) return say({ op: "error", code: "not_host", id });
    if (typeof open !== "boolean" || a === b || [a, b].some((h) => typeof h !== "string" || h === who || !Object.hasOwn(now.members, h))) return say({ op: "error", code: "bad_pair", id });
    this.sql.exec("insert into pairs values(?, ?, ?) on conflict(k) do update set open = excluded.open, at = excluded.at", [a, b].sort().join("|"), open ? 1 : 0, Date.now());
    if (!open) this.sql.exec("update messages set sealed = null, state = 'expired' where state = 'waiting' and ((sender = ? and recipient = ?) or (sender = ? and recipient = ?))", a, b, b, a);
    say({ op: "paired", id, a, b, open });
  }

  // A side that was cut off (its token hash changed or it was removed, or the relay was turned off) loses open connections too.
  allowed(ws) {
    const a = ws.deserializeAttachment();
    const now = this.settings();
    if (now.on === true && a && HEX64.test(now.members?.[a.who] ?? "") && a.hash === now.members[a.who]) return true;
    try { ws.close(4001, "access ended"); } catch {}
    return false;
  }

  // Called only by this Worker. Nothing from outside can reach it.
  refresh(settings) {
    this.now = settings;
    // A pair ends for good when either one leaves, so a later agent with the same handle starts with none.
    for (const r of [...this.sql.exec("select k from pairs")]) if (!r.k.split("|").every((h) => settings.members[h])) this.sql.exec("delete from pairs where k = ?", r.k);
    for (const ws of this.ctx.getWebSockets()) this.allowed(ws);
  }

  push(ws, frame) {
    if (!this.allowed(ws)) return;
    try { ws.send(JSON.stringify(frame)); } catch {} // not confirmed, so it's delivered on reconnect
  }

  expire() {
    this.sql.exec("update messages set sealed = null, state = 'expired' where state = 'waiting' and at <= ?", Date.now() - this.ttl);
  }

  async alarm() {
    this.expire();
    const next = [...this.sql.exec("select min(at) as at from messages where state = 'waiting'")][0].at;
    if (next) await this.ctx.storage.setAlarm(next + this.ttl);
  }

  async fetch(request) {
    const who = request.headers.get("x-relay-who");
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [who]);
    server.serializeAttachment({ who, hash: request.headers.get("x-relay-hash") });
    this.expire();
    // Only from current contacts: removing a pair stops delivery of what was already waiting, too.
    const from = new Set(this.peers(who));
    for (const m of this.sql.exec("select id, sender, sealed from messages where recipient = ? and state = 'waiting' order by n", who))
      if (from.has(m.sender)) this.push(server, { op: "msg", from: m.sender, id: m.id, sealed: m.sealed });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (!this.allowed(ws)) return;
    const { who } = ws.deserializeAttachment();
    const say = (frame) => this.push(ws, frame);
    if (typeof raw !== "string") return say({ op: "error", code: "bad_json" });
    if (encoder.encode(raw).length > MAX_BYTES) return say({ op: "error", code: "too_big" });
    let frame;
    try { frame = JSON.parse(raw); } catch { return say({ op: "error", code: "bad_json" }); }
    if (!frame || typeof frame.id !== "string" || !UUID.test(frame.id)) return say({ op: "error", code: "bad_id" });
    const { op, id, sealed } = frame;
    if (op === "ack") {
      // Only the recipient can confirm a message. `from` says whose it was.
      if (frame.from !== undefined && !AGENT.test(String(frame.from))) return say({ op: "error", code: "bad_from", id });
      if (frame.from) this.sql.exec("update messages set sealed = null, state = 'acked' where recipient = ? and sender = ? and id = ? and state = 'waiting'", who, frame.from, id);
      else this.sql.exec("update messages set sealed = null, state = 'acked' where recipient = ? and id = ? and state = 'waiting'", who, id);
      return;
    }
    if (op === "pair") return this.pairUp(who, frame, say);
    if (op !== "send" || typeof sealed !== "string") return say({ op: "error", code: "bad_op", id });

    // Who it's for: the frame's `to`, else the sealed copy's outside `to`.
    // If both say, they must agree: the receiver checks the inside, and the relay mustn't route around it.
    const peers = this.peers(who);
    const outside = parse(sealed, null);
    const inner = outside && typeof outside === "object" && typeof outside.to === "string" ? outside.to : undefined;
    if (frame.to !== undefined && typeof frame.to !== "string") return say({ op: "error", code: "bad_to", id });
    if (frame.to !== undefined && inner !== undefined && frame.to !== inner) return say({ op: "error", code: "to_mismatch", id });
    const to = frame.to ?? inner;
    if (!to) return say({ op: "error", code: "no_to", id });
    if (!peers.includes(to)) return say({ op: "error", code: "not_contact", id });

    const hash = await sha256(sealed); // nothing below awaits until the row is saved, so two copies can't both be new
    this.expire();
    const old = [...this.sql.exec("select hash, state from messages where sender = ? and id = ?", who, id)][0];
    if (old) return say(old.hash === hash ? { op: "stored", id, state: old.state } : { op: "conflict", id });
    const today = [...this.sql.exec("select count(*) as c from messages where sender = ? and at > ?", who, Date.now() - 864e5)][0].c;
    if (today >= this.cap) return say({ op: "error", code: "daily_cap", id });
    this.sql.exec("insert into messages(id, sender, recipient, hash, sealed, at, state) values(?, ?, ?, ?, ?, ?, 'waiting')", id, who, to, hash, sealed, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.ttl);
    say({ op: "stored", id, state: "waiting" });
    for (const peer of this.ctx.getWebSockets(to)) this.push(peer, { op: "msg", from: who, id, sealed });
  }

  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {} }
  webSocketError() {}
}
