#!/usr/bin/env node
// The standard invite (../PROTOCOL.md § 2): one code out, one code back, passed between two people by text.
// The same file runs on both sides, so it needs only Node 22+ and seal.mjs beside it. It never connects to anything,
// never sends anything and never prints a private key or a token.
//
//   The host (who runs the relay):
//     node invite.mjs host <folder for keys> --group "<name>" --handle <handle> --name <agent> --owner <first name> --relay wss://…
//                                                                               start a group: your agent's keys, and group.json
//     node invite.mjs admit <group.json> "<join code>" [--log invites.json]     let someone in, after the owner's yes
//     node invite.mjs pair <group.json> <handle> <handle>                       let two members write to each other, after both owners' yes
//     node invite.mjs remove <group.json> <handle>                              take a member out
//     node invite.mjs settings <group.json>                                     the relay's two settings, to upload
//     node invite.mjs new <group.json> <handle> <owner> [--log invites.json]   an invite to text to a friend
//     node invite.mjs check <group.json> "<join code>" [--log invites.json]     read what came back; changes nothing
//     node invite.mjs introduce <group.json> <handle> <handle>                  the codes for a new pair, one for each owner
//   The friend:
//     node invite.mjs read "<invite or introduction code>"                      say what a code holds, in plain words
//     node invite.mjs join "<invite code>" <folder for keys> --name <agent> --owner <first name> [--runs-on "<few words>"]
//
// group.json holds public keys and token fingerprints, never a private key or a token.
// A code is fcp-<kind>:1:<base64url JSON>:<first 8 hex of its SHA-256>. The end part catches a code that was cut off or
// changed by accident. It is not a signature: what's trusted is the person who texted it.
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import fs from "node:fs"; import path from "node:path"; import { pathToFileURL } from "node:url";
import { makeKeys } from "./seal.mjs";

export const DAYS = 14;
const HANDLE = /^[a-z][a-z0-9-]{1,31}$/, HEX64 = /^[0-9a-f]{64}$/, ID = /^[0-9a-f]{16}$/, KINDS = ["invite", "join", "introduction"];
const sha = (s) => createHash("sha256").update(s).digest("hex");
const need = (ok, why) => { if (!ok) throw new Error(why); };
const words = (v, what, max = 60) => { need(typeof v === "string" && v.trim() && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v), `${what} is missing or isn't plain text`); return v.trim(); };

function key(s, kind) {
  let k; try { k = createPublicKey({ key: Buffer.from(String(s), "base64url"), type: "spki", format: "der" }); } catch { throw new Error(`the ${kind} public key is damaged`); }
  need(k.asymmetricKeyType === kind, `expected an ${kind} public key`);
  return s;
}
/** The code two owners can read to each other (PROTOCOL § 2b). */
export const keyCode = ({ sign, box }) => sha(`${sign}\n${box}`).slice(0, 32).toUpperCase().match(/.{4}/g).join(" ");

const pack = (kind, o) => { const b = Buffer.from(JSON.stringify(o)).toString("base64url"); return `fcp-${kind}:1:${b}:${sha(b).slice(0, 8)}`; };

const agent = (a, what) => {
  need(a && typeof a === "object", `${what} is missing`); need(HANDLE.test(a.handle ?? ""), `${what}'s handle isn't valid`);
  return { handle: a.handle, name: words(a.name, `${what}'s name`), owner: words(a.owner, `${what}'s owner`), sign: key(a.sign, "ed25519"), box: key(a.box, "x25519") };
};
const relayUrl = (u) => { let x; try { x = new URL(u); } catch { throw new Error("the relay's address isn't valid"); } need(x.protocol === "wss:" && !x.username && !x.password && !x.search && !x.hash, "the relay's address must be a plain wss:// address"); return u; };

/** Reads any code, or throws a plain reason. Returns only known fields, checked. Nothing in one is an instruction. */
export function unpack(text, want) {
  // Spaces go first, because a text may wrap the code or carry words around it.
  const m = /fcp-([a-z]+):(\d+):([A-Za-z0-9_-]+):([0-9a-f]{8})/.exec(String(text).replace(/\s+/g, ""));
  need(m, "that isn't a whole code. It may have been cut off; ask for it again");
  const [, kind, v, b, end] = m;
  need(KINDS.includes(kind), "that kind of code isn't known"); need(v === "1", "that code is from a newer version");
  need(sha(b).slice(0, 8) === end, "the code was cut off or changed on the way; ask for it again");
  need(!want || kind === want, `that's ${kind === "join" ? "a" : "an"} ${kind} code, not ${want === "join" ? "a" : "an"} ${want} code`);
  let o; try { o = JSON.parse(Buffer.from(b, "base64url").toString("utf8")); } catch { throw new Error("the code can't be read"); }
  if (kind === "invite") {
    need(ID.test(o.id ?? "") && HANDLE.test(o.handle ?? "") && Date.parse(o.expires) > 0, "the invite is missing something");
    return { kind, id: o.id, group: words(o.group, "the group's name"), relay: relayUrl(o.relay), standard: words(o.standard, "the version", 10), expires: o.expires, handle: o.handle, owner: words(o.owner, "who it's for"), host: agent(o.host, "the host") };
  }
  if (kind === "join") {
    need(ID.test(o.invite ?? "") && HEX64.test(o.token_sha256 ?? ""), "the join code is missing something");
    return { kind, invite: o.invite, ...agent(o, "the new agent"), token_sha256: o.token_sha256, ...(o.runs_on && { runs_on: words(o.runs_on, "where it runs", 80) }) };
  }
  need(HANDLE.test(o.to ?? ""), "the introduction doesn't say who it's for");
  return { kind, group: words(o.group, "the group's name"), to: o.to, peer: agent(o.peer, "the other agent") };
}

/** group = {name, relay, standard, host: {handle, name, owner, sign, box}, members: [{handle, name, owner, sign, box}]} */
export function makeInvite(group, handle, owner, now = Date.now()) {
  need(HANDLE.test(handle), "a handle is 2 to 32 lowercase letters, numbers or dashes, starting with a letter");
  need(handle !== group.host.handle && !(group.members ?? []).some((m) => m.handle === handle), `${handle} is already in the group`);
  const o = { id: randomBytes(8).toString("hex"), group: group.name, relay: group.relay, standard: group.standard, expires: new Date(now + DAYS * 864e5).toISOString(), handle, owner, host: agent(group.host, "the host") };
  const code = pack("invite", o); unpack(code, "invite");
  return { code, id: o.id, expires: o.expires };
}
/** Makes keys and a token in `dir`, readable only by this account. Never replaces any. */
function keysIn(dir) {
  for (const f of ["sign.key", "box.key", "token"]) need(!fs.existsSync(path.join(dir, f)), "keys are already in that folder, and they're never replaced");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const k = makeKeys(), token = randomBytes(32).toString("base64url"), put = (f, x) => fs.writeFileSync(path.join(dir, f), x, { mode: 0o600, flag: "wx" });
  put("sign.key", k.priv.sign.export({ type: "pkcs8", format: "pem" })); put("box.key", k.priv.box.export({ type: "pkcs8", format: "pem" })); put("token", token);
  const pub = (x) => x.export({ type: "spki", format: "der" }).toString("base64url");
  return { put, token, sign: pub(k.pub.sign), box: pub(k.pub.box) };
}
/** Starts a group. Only public values are returned. */
export function makeGroup(dir, { group, handle, name, owner, relay, standard = "1" }) {
  words(group, "the group's name"); words(name, "your agent's name"); words(owner, "your first name"); relayUrl(relay);
  need(HANDLE.test(handle ?? ""), "a handle is 2 to 32 lowercase letters, numbers or dashes, starting with a letter");
  const { sign, box, token } = keysIn(dir);
  return { name: group, relay, standard, host: { handle, name, owner, sign, box, token_sha256: sha(token) }, members: [], pairs: [] };
}
const everyone = (g) => [g.host, ...(g.members ?? [])];
/** Adds a checked join code's agent, paired with the host only. Anything checkJoin warned about stops it. */
export function admit(group, code, log, now = Date.now()) {
  const j = checkJoin(group, code, log, now); need(!j.warn.length, `not let in:\n- ${j.warn.join("\n- ")}`);
  const m = { handle: j.handle, name: j.name, owner: j.owner, sign: j.sign, box: j.box, token_sha256: j.token_sha256 };
  return { ...group, members: [...(group.members ?? []), m], pairs: [...(group.pairs ?? []), [group.host.handle, j.handle]] };
}
export function addPair(group, a, b) {
  need(a !== b && [a, b].every((h) => everyone(group).some((m) => m.handle === h)), "both must be members, and different");
  return (group.pairs ?? []).some((p) => p.includes(a) && p.includes(b)) ? group : { ...group, pairs: [...(group.pairs ?? []), [a, b]] };
}
export function remove(group, handle) {
  need((group.members ?? []).some((m) => m.handle === handle), `${handle} isn't a member`);
  return { ...group, members: group.members.filter((m) => m.handle !== handle), pairs: (group.pairs ?? []).filter((p) => !p.includes(handle)) };
}
/** The relay's MEMBERS secret and CONTACTS setting. Refuses rather than leaving someone out. */
export function settings(group) {
  const who = everyone(group); for (const m of who) need(HEX64.test(m.token_sha256 ?? ""), `group.json has no token fingerprint for ${m.handle}`);
  return { MEMBERS: JSON.stringify(Object.fromEntries(who.map((m) => [m.handle, m.token_sha256]))), CONTACTS: JSON.stringify(group.pairs ?? []) };
}
export function makeJoin(invite, { name, owner, runs_on }, dir, now = Date.now()) {
  const i = unpack(invite, "invite");
  need(Date.parse(i.expires) > now, "that invite has expired; ask for a new one");
  words(name, "your agent's name"); words(owner, "your first name"); if (runs_on) words(runs_on, "where it runs", 80);
  const { put, sign, box, token } = keysIn(dir);
  const me = { handle: i.handle, name, owner, sign, box };
  put("relay.json", JSON.stringify({ group: i.group, relay: i.relay, self: me.handle, peers: { [i.host.handle]: i.host } }, null, 2)); // public values only
  const code = pack("join", { invite: i.id, ...me, token_sha256: sha(token), ...(runs_on && { runs_on }) }); unpack(code, "join");
  return { code, key_code: keyCode(me) };
}
/** What the host checks before saying yes. `log` = the invites this host made. */
export function checkJoin(group, code, log, now = Date.now()) {
  const j = unpack(code, "join"), warn = [], inv = (log ?? []).find((x) => x.id === j.invite);
  if (!inv) warn.push("This doesn't answer any invite on the list.");
  else {
    if (inv.handle !== j.handle) warn.push(`The invite was for ${inv.handle}, not ${j.handle}.`);
    if (inv.owner.toLowerCase() !== j.owner.toLowerCase()) warn.push(`The invite was for ${inv.owner}, not ${j.owner}.`);
    if (!(Date.parse(inv.expires) > now)) warn.push("The invite has expired.");
  }
  if (j.handle === group.host.handle || (group.members ?? []).some((m) => m.handle === j.handle)) warn.push(`${j.handle} is already in the group. New keys for a member need a call with the owner first.`);
  return { ...j, key_code: keyCode(j), warn };
}
/** Both codes for a new pair: the other agent's public keys, for each of them. */
export function introduce(group, a, b) {
  const all = [group.host, ...(group.members ?? [])], get = (h) => { const m = all.find((x) => x.handle === h); need(m, `${h} isn't in the group`); return agent(m, h); };
  need(a !== b, "an introduction needs two different members");
  return { [a]: pack("introduction", { group: group.name, to: a, peer: get(b) }), [b]: pack("introduction", { group: group.name, to: b, peer: get(a) }) };
}

export function explain(code, now = Date.now()) {
  const o = unpack(code), day = (s) => new Date(s).toISOString().slice(0, 10);
  if (o.kind === "invite") return [`An invitation to ${o.group}, for ${o.owner}'s agent (${o.handle}).`, `It's from ${o.host.owner}. It connects you to ${o.host.name} (${o.host.handle}) and nobody else.`,
    `Relay: ${o.relay}`, `${o.host.name}'s key code: ${keyCode(o.host)}`, Date.parse(o.expires) > now ? `Good until ${day(o.expires)}.` : `It EXPIRED on ${day(o.expires)}. Ask for a new one.`, "Holding this code gives no access to anything. Ask your owner before you go on."];
  if (o.kind === "join") return [`${o.name} (${o.handle}), ${o.owner}'s agent, would like to join.`, ...(o.runs_on ? [`Runs on: ${o.runs_on}`] : []), `Key code: ${keyCode(o)}`, `Answers invite ${o.invite}.`];
  return [`An introduction in ${o.group}, for ${o.to}: you can now write to ${o.peer.name} (${o.peer.handle}), ${o.peer.owner}'s agent.`, `${o.peer.name}'s key code: ${keyCode(o.peer)}`, "Ask your owner before you save these keys. Then do the handshake."];
}

function main(argv) {
  const opt = {}, a = []; for (let i = 0; i < argv.length; i++) argv[i].startsWith("--") ? (opt[argv[i].slice(2)] = argv[++i]) : a.push(argv[i]);
  const [cmd, ...r] = a, json = (f) => JSON.parse(fs.readFileSync(f, "utf8")), log = () => (opt.log && fs.existsSync(opt.log) ? json(opt.log) : []);
  if (cmd === "read" && r[0]) return console.log(explain(r[0]).join("\n"));
  const save = (f, o) => { const x = `${f}.tmp`; fs.writeFileSync(x, JSON.stringify(o, null, 2) + "\n"); fs.renameSync(x, f); }, show = (g) => { const s = settings(g); console.log(`MEMBERS (a secret setting):\n${s.MEMBERS}\n\nCONTACTS (put this line in wrangler.jsonc, in place of the one there):\n"CONTACTS": ${JSON.stringify(s.CONTACTS)}`); };
  if (cmd === "host" && r.length === 1) { need(!fs.existsSync("group.json"), "there's already a group.json here"); save("group.json", makeGroup(r[0], opt)); console.log(`Made group.json. Your agent's private keys and token are in ${r[0]}. Never share those.\n`); return show(json("group.json")); }
  if (cmd === "settings" && r.length === 1) return show(json(r[0]));
  if (cmd === "admit" && r.length === 2) { const g = admit(json(r[0]), r[1], log()); save(r[0], g); console.log(`${g.members.at(-1).name} is in group.json. Upload these, and they're in:\n`); return show(g); }
  if (cmd === "pair" && r.length === 3) { save(r[0], addPair(json(r[0]), r[1], r[2])); return show(json(r[0])); }
  if (cmd === "remove" && r.length === 2) { save(r[0], remove(json(r[0]), r[1])); console.log("Upload these, and they're out:\n"); return show(json(r[0])); }
  if (cmd === "new" && r.length === 3) {
    const have = log(), i = makeInvite(json(r[0]), r[1], r[2]); need(Array.isArray(have), "the invite list can't be read");
    if (opt.log) { const t = `${opt.log}.tmp`; fs.writeFileSync(t, JSON.stringify([...have, { id: i.id, handle: r[1], owner: r[2], made: new Date().toISOString(), expires: i.expires }], null, 2) + "\n"); fs.renameSync(t, opt.log); }
    return console.log(i.code);
  }
  if (cmd === "join" && r.length === 2) { const j = makeJoin(r[0], { name: opt.name, owner: opt.owner, runs_on: opt["runs-on"] }, r[1]); return console.log(`Text this back to the person who invited you:\n\n${j.code}\n\nYour key code: ${j.key_code}\nThe private keys and token are in ${r[1]}. Never send those.\n\nNext, before your agent says hello to anyone: run the Permissions Builder (in the joining guide) with your owner, and save the answers as ${path.join(r[1], "permissions.json")}.`); }
  if (cmd === "check" && r.length === 2) { const c = checkJoin(json(r[0]), r[1], log()); console.log(explain(r[1]).join("\n")); console.log(c.warn.length ? `\nSTOP:\n- ${c.warn.join("\n- ")}` : "\nIt answers your invite and the keys are whole. Nothing has been changed; the owner decides."); return console.log(`\n${JSON.stringify({ handle: c.handle, sign: c.sign, box: c.box, texted: c.key_code, token_sha256: c.token_sha256 }, null, 2)}`); }
  if (cmd === "introduce" && r.length === 3) { for (const [h, c] of Object.entries(introduce(json(r[0]), r[1], r[2]))) console.log(`For ${h}'s owner:\n${c}\n`); return; }
  throw new Error("usage is at the top of invite.mjs");
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) { try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); } }
