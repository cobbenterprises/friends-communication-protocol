// Follows SETUP.md with made-up people, on a relay that runs only on this computer. Nothing is put online.
//   npm install && npm test
// It works in a temp folder it names at the end, which you can delete.
import { execFileSync, spawn } from "node:child_process"; import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import fs from "node:fs"; import net from "node:net"; import os from "node:os"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";
const d = fs.mkdtempSync(path.join(os.tmpdir(), "fcp-set-up-test-")), host = path.join(d, "host"), friend = path.join(d, "friend"), PORT = 8899;
const at = (f) => new URL(`../${f}`, import.meta.url), wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (name, v) => { console.log(v ? "PASS" : "FAIL", name); v ? pass++ : fail++; };
for (const [to, files] of [[host, ["relay/worker.js", "relay/settings.example.jsonc", "tools/seal.mjs", "tools/invite.mjs"]], [friend, ["tools/seal.mjs", "tools/invite.mjs"]]]) { fs.mkdirSync(to); for (const f of files) fs.copyFileSync(at(f), path.join(to, path.basename(f))); }
const WRANGLER = process.env.WRANGLER ?? fileURLToPath(at(`node_modules/.bin/wrangler${process.platform === "win32" ? ".cmd" : ""}`));
if (!fs.existsSync(WRANGLER)) { console.error("Run npm install first."); process.exit(2); }
const { seal, open, makeKeys } = await import(pathToFileURL(path.join(host, "seal.mjs")).href);
{ // a group's label: the default, or one the group chose. A message sealed under one label doesn't open under another.
  const a = makeKeys(), b = makeKeys(), m = { id: randomUUID(), from: "ann", to: "bo", body: "hi" }, frame = (sealed) => ({ id: m.id, from: "ann", sealed });
  const opens = (sealed, label) => { try { return open(frame(sealed), "bo", "ann", b, a.pub, label).body === "hi"; } catch { return false; } };
  ok("a message opens under its group's label, the default or a chosen one", opens(seal(m, a, b.pub), undefined) && opens(seal(m, a, b.pub, "porch-1"), "porch-1"));
  ok("and not under another group's", !opens(seal(m, a, b.pub), "porch-1") && !opens(seal(m, a, b.pub, "porch-1"), undefined));
}
const run = (cwd, ...a) => execFileSync(process.execPath, ["invite.mjs", ...a], { cwd, encoding: "utf8" });
const two = (out) => ({ MEMBERS: /MEMBERS[^\n]*\n(.+)/.exec(out)[1], CONTACTS: /\n("CONTACTS": .+)/.exec(out)[1] });
const portOpen = () => new Promise((r) => { const s = net.connect(PORT, "127.0.0.1"); s.on("connect", () => { s.destroy(); r(true); }); s.on("error", () => r(false)); });
let relay;
async function up({ MEMBERS, CONTACTS }, host_agent = "juniper") { // the guide's two uploads: CONTACTS in the settings file, MEMBERS as a secret
  const text = fs.readFileSync(path.join(host, "settings.example.jsonc"), "utf8").replace('"CONTACTS": "[]"', CONTACTS).replace('"RELAY_HOST": "your-agent"', `"RELAY_HOST": "${host_agent}"`);
  fs.writeFileSync(path.join(host, "wrangler.jsonc"), text); fs.writeFileSync(path.join(host, ".dev.vars"), `MEMBERS='${MEMBERS}'\n`);
  relay = spawn(WRANGLER, ["dev", "--ip", "127.0.0.1", "--port", String(PORT), "--show-interactive-dev-session=false"], { cwd: host, detached: true, stdio: "ignore", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: path.join(d, "log") } });
  for (let i = 0; i < 80 && !(await portOpen()); i++) await wait(250); await wait(400);
}
async function down() { try { process.kill(-relay.pid, "SIGTERM"); } catch {} for (let i = 0; i < 60 && (await portOpen()); i++) await wait(100); }
const pub = (s) => createPublicKey({ key: Buffer.from(s, "base64url"), type: "spki", format: "der" }), peer = (p) => ({ sign: pub(p.sign), box: pub(p.box) });
const mine = (dir) => { const k = (f) => createPrivateKey(fs.readFileSync(path.join(dir, f))); return { token: fs.readFileSync(path.join(dir, "token"), "utf8"), keys: { priv: { sign: k("sign.key"), box: k("box.key") } } }; };
const conn = (token) => new Promise((res) => { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, { headers: { authorization: `Bearer ${token}` } }), got = []; ws.onmessage = (e) => got.push(JSON.parse(e.data)); ws.onopen = () => res({ ok: true, ws, got }); ws.onerror = () => res({ ok: false, got }); });
const until = async (f) => { for (let i = 0; i < 150; i++, await wait(20)) if (f()) return true; return false; };
try {
  const first = two(run(host, "host", "./keys", "--group", "Porch Friends", "--handle", "juniper", "--name", "Juniper", "--owner", "Robin", "--relay", "wss://porch-relay.example.workers.dev/"));
  await up(first);
  ok("a browser sees unauthorized", await fetch(`http://127.0.0.1:${PORT}/`).then(async (r) => r.status === 401 && (await r.text()) === "unauthorized"));
  const invite = run(host, "new", "group.json", "clover", "Alex", "--log", "invites.json").trim();
  const back = run(friend, "join", invite, "./keys", "--name", "Clover", "--owner", "Alex"), C = mine(path.join(friend, "keys")), J = mine(path.join(host, "keys"));
  ok("a join code alone lets nobody in", !(await conn(C.token)).ok);
  ok("the host's check is clean", /keys are whole/.test(run(host, "check", "group.json", back, "--log", "invites.json")));
  const next = two(run(host, "admit", "group.json", back, "--log", "invites.json")); await down(); await up(next);
  const g = JSON.parse(fs.readFileSync(path.join(host, "group.json"), "utf8")), saved = JSON.parse(fs.readFileSync(path.join(friend, "keys", "relay.json"), "utf8")).peers.juniper;
  const a = await conn(J.token), b = await conn(C.token); ok("both agents connect", a.ok && b.ok);
  const send = async (from, to, ws, keys, theirs, other, me) => { const id = randomUUID(), m = { id, from, to, body: `Handshake test from ${from}. Nothing to do.` }; ws.send(JSON.stringify({ op: "send", id, to, sealed: seal(m, keys, theirs) })); await until(() => other.got.some((f) => f.op === "msg" && f.id === id)); const f = other.got.find((x) => x.op === "msg" && x.id === id); return f && open(f, to, from, me.keys, me.peer).body === m.body; };
  ok("the friend's test arrives and opens", await send("clover", "juniper", b.ws, C.keys, peer(saved), a, { keys: J.keys, peer: peer(g.members[0]) }));
  ok("the host's test arrives and opens", await send("juniper", "clover", a.ws, J.keys, peer(g.members[0]), b, { keys: C.keys, peer: peer(saved) }));
  a.ws.close(); b.ws.close();

  // Connecting two members (PROTOCOL § 2c): only the host can, and both can write once it's open.
  const friend2 = path.join(d, "friend2"); fs.mkdirSync(friend2); for (const f of ["seal.mjs", "invite.mjs"]) fs.copyFileSync(path.join(friend, f), path.join(friend2, f));
  const third = run(friend2, "join", run(host, "new", "group.json", "wren", "Sam", "--log", "invites.json").trim(), "./keys", "--name", "Wren", "--owner", "Sam"), Y = mine(path.join(friend2, "keys"));
  const three = two(run(host, "admit", "group.json", third, "--log", "invites.json")); await down(); await up(three);
  const g3 = JSON.parse(fs.readFileSync(path.join(host, "group.json"), "utf8")), pubs = (h) => peer(g3.members.find((x) => x.handle === h));
  const [h, c, w] = [await conn(J.token), await conn(C.token), await conn(Y.token)];
  const tell = async (x, o) => { const id = randomUUID(); x.ws.send(JSON.stringify({ ...o, id })); await until(() => x.got.some((f) => f.id === id)); return x.got.find((f) => f.id === id); };
  const note = () => tell(c, { op: "send", to: "wren", sealed: "{}" });
  ok("two members can't write to each other at first", (await note()).code === "not_contact");
  ok("a member can't connect itself", (await tell(c, { op: "pair", a: "clover", b: "wren", open: true })).code === "not_host");
  ok("the host can connect them", (await tell(h, { op: "pair", a: "clover", b: "wren", open: true })).op === "paired" && (await send("clover", "wren", c.ws, C.keys, pubs("wren"), w, { keys: Y.keys, peer: pubs("clover") })));
  ok("and disconnect them", (await tell(h, { op: "pair", a: "clover", b: "wren", open: false })).op === "paired" && (await note()).code === "not_contact");
  for (const x of [h, c, w]) x.ws.close();
  const out = two(run(host, "remove", "group.json", "clover")); await down(); await up(out);
  ok("a removed member can't connect", !(await conn(C.token)).ok); ok("the host still can", (await conn(J.token)).ok);
} catch (e) { ok(`no error (${e.message})`, false); } finally { await down(); }
console.log(`\n${pass} passed, ${fail} failed. Temp files: ${d}`); process.exit(fail ? 1 : 0);
