#!/usr/bin/env node
// Tests the page on https (build/https/) of a built image, in local Docker.
//
//   node test/https-page.mjs <image> <host> [client script to replace by a sleep]
//
// For packages that differ: HTTP_PORT, API_GET (a path that answers 200), API_POST,
// NO_WS=1, GUARDED (pages with secrets), CLIENT_ALSO (shell line run in place of the
// client), ADD_HOST=name:address (one outside name that a package needs to start: the
// Prysm beacon chain's monitor asks nodejs.org). eth2validator, whose page talks to the client itself:
//   HTTP_PORT=81 NO_WS=1 API_GET=/api/eth/v1/keystores GUARDED=/auth-token.txt \
//   CLIENT_ALSO='echo secret >/usr/share/nginx/wizard/auth-token.txt; node -e "require(\"http\").createServer((q,s)=>{s.statusCode=q.url.startsWith(\"/eth/v1/keystores\")?200:404;q.resume();q.on(\"end\",()=>s.end(\"{}\"))}).listen(7500)" &' \
//   node test/https-page.mjs <image> eth2validator.my.ava.do /scripts/start.sh
//
// It needs docker, openssl 3.4+ and Node 20+. Next to the package it starts two
// small containers: one plays the DAPPMANAGER (certificate, JWT token) and the
// WAMP router, which answers with the Origin it was sent; the other one plays
// iso.ava.do, the second source. Names outside the test's own network don't
// resolve (--dns 127.0.0.1): *.my.ava.do is in the public DNS too, and a machine
// connected to an AVADO would reach the real box as soon as a stand-in stops. The client
// program is replaced by a sleep: what is tested is that nothing ever restarts it.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

const [image, HOST, clientScript] = process.argv.slice(2);
const HTTP_PORT = process.env.HTTP_PORT || "80";
const API_GET = process.env.API_GET || "/api/ping";
const NO_WS = Boolean(process.env.NO_WS);
const GUARDED = (process.env.GUARDED || "").split(" ").filter(Boolean); // pages with secrets, e.g. /auth-token.txt
const id = `https-page-${process.pid}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "https-page-"));
const www = path.join(dir, "www"); // what the DAPPMANAGER serves
const iso = path.join(dir, "iso"); // what iso.ava.do serves
fs.mkdirSync(www);
fs.mkdirSync(iso);
const run = promisify(execFile);
const docker = (...a) => run("docker", a, { maxBuffer: 1 << 26 }).then((r) => r.stdout.trim());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
const ok = (what, good, detail = "") => {
  if (!good) failed++;
  console.log(`${good ? "ok  " : "FAIL"} ${what}${good || detail === "" ? "" : `: ${detail}`}`);
};
async function until(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw Error(`nothing after ${ms / 1000} s: ${what}`);
    await sleep(300);
  }
}

// ---- certificates -------------------------------------------------------
const CA = path.join(dir, "ca");
const ssl = (...a) => execFileSync("openssl", a, { stdio: ["ignore", "ignore", "pipe"] });
const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
ssl("req", "-x509", ...EC, "-keyout", `${CA}.key`, "-out", `${CA}.crt`, "-days", "30", "-subj", "/CN=test CA");
const stamp = (days) => new Date(Date.now() + days * 86400e3).toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
function pair(name, san = "*.my.ava.do", from = -1, to = 60) {
  const f = path.join(dir, name);
  ssl("req", "-x509", ...EC, "-keyout", `${f}.key`, "-out", `${f}.crt`, "-CA", `${CA}.crt`, "-CAkey", `${CA}.key`,
    "-not_before", stamp(from), "-not_after", stamp(to), "-subj", "/CN=test", "-addext", `subjectAltName=DNS:${san}`);
  return { crt: fs.readFileSync(`${f}.crt`, "utf8"), key: fs.readFileSync(`${f}.key`, "utf8") };
}
const good = pair("good");
const renewed = pair("renewed");
const BAD = {
  expired: pair("expired", "*.my.ava.do", -90, -1),
  "valid for less than a day": pair("short", "*.my.ava.do", -90, 0.5),
  "not valid yet": pair("early", "*.my.ava.do", 2, 60),
  "for another name": pair("other", "*.example.com"),
  "for my.ava.do only": pair("apex", "my.ava.do"),
  "with another key": { crt: renewed.crt, key: good.key },
  "with a damaged key": { crt: renewed.crt, key: renewed.key.slice(0, 60) },
  "an html page": { crt: "<html>login</html>", key: "<html>login</html>" },
  empty: { crt: "", key: "" },
};
const serve = (p, from = www) => {
  for (const ext of ["crt", "key"]) {
    const f = path.join(from, `my.ava.do.${ext}`);
    if (p) fs.writeFileSync(f, p[ext]);
    else fs.rmSync(f, { force: true });
  }
};

// ---- the box around the package -----------------------------------------
fs.writeFileSync(path.join(www, "jwttoken.txt"), "0".repeat(64));
fs.writeFileSync(path.join(dir, "box.js"), `
  const http = require("http"), fs = require("fs");
  http.createServer((q, s) => fs.readFile("/www" + q.url.split("?")[0], (e, b) => { s.statusCode = e ? 404 : 200; s.end(e ? "<html>not found</html>" : b); })).listen(80);
  const router = http.createServer((q, s) => s.end("router"));
  router.on("upgrade", (q, c) => c.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nX-Seen-Origin: " + (q.headers.origin ?? "none") + "\\r\\nX-Seen-Host: " + q.headers.host + "\\r\\n\\r\\n"));
  router.listen(8080);
`);
fs.writeFileSync(path.join(dir, "client.sh"), `#!/bin/sh\n${process.env.CLIENT_ALSO || ""}\nexec sleep 1000000\n`, { mode: 0o755 });
const pkg = `${id}-pkg`;
const box = `${id}-box`;
const isoBox = `${id}-iso`;
const CLOSED = ["--dns", "127.0.0.1"];
const startBox = () =>
  docker("run", "-d", "--name", box, ...CLOSED, "--network", id, "--network-alias", "dappmanager.my.ava.do", "--network-alias", "wamp.my.ava.do",
    "--network-alias", "my.wamp.dnp.dappnode.eth", "-v", `${www}:/www:ro`, "-v", `${dir}/box.js:/box.js:ro`, "node:24-alpine", "node", "/box.js");
const port = async (p) => Number((await docker("port", pkg, `${p}/tcp`)).split("\n")[0].split(":").pop());

// ---- requests -----------------------------------------------------------
let P80, P443;
/** One request with full control of the headers; answers {status, headers, body} or {error}. */
function ask(secure, pathname, { method = "GET", headers = {}, body, host = HOST, sni = HOST } = {}) {
  return new Promise((resolve) => {
    const opts = { method, path: pathname, headers: { Host: host, Connection: "close", ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) } };
    opts.createConnection = () =>
      secure ? tls.connect({ host: "127.0.0.1", port: P443, servername: sni, ca: fs.readFileSync(`${CA}.crt`) }) : net.connect(P80, "127.0.0.1");
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("upgrade", (res, socket) => resolve({ status: 101, headers: res.headers, socket }));
    req.on("error", (e) => resolve({ status: 0, error: e.code || e.message }));
    req.setTimeout(30_000, () => req.destroy(Error("timeout")));
    req.end(body);
  });
}
const WS = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" };
const ws = async (headers, o = {}) => {
  const r = await ask(true, "/ws", { headers: { ...WS, ...headers }, ...o });
  if (!o.keep) r.socket?.destroy();
  return r;
};
const served = () =>
  new Promise((resolve) => {
    const s = tls.connect({ host: "127.0.0.1", port: P443, servername: HOST, rejectUnauthorized: false }, () => {
      resolve(s.getPeerCertificate().fingerprint256);
      s.destroy();
    });
    s.on("error", () => resolve(null));
  });
const print = (p) => execFileSync("openssl", ["x509", "-noout", "-fingerprint", "-sha256"], { input: p.crt }).toString().trim().split("=")[1];
const check = () => docker("exec", pkg, "/opt/https-cert.sh", "once").then(() => true, () => false);
const httpWorks = async () => {
  const r = await ask(false, "/");
  return r.status === 200 && /<html/i.test(r.body);
};
/** The client's process: must stay the same one through everything but a container restart. */
const client = () => docker("exec", pkg, "sh", "-c", "for p in /proc/[0-9]*; do tr '\\0' ' ' <$p/cmdline 2>/dev/null | grep -q '[s]leep 1000000' && cut -d' ' -f1,22 $p/stat; done; true");

async function cleanUp() {
  await Promise.allSettled([pkg, box, isoBox].map((c) => docker("rm", "-f", c)));
  await docker("network", "rm", id).catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => cleanUp().finally(() => process.exit(1)));

try {
  serve(null);
  await docker("network", "create", id);
  await startBox();
  await docker("run", "-d", "--name", isoBox, ...CLOSED, "--network", id, "--network-alias", "iso.ava.do", "-v", `${iso}:/www:ro`, "-v", `${dir}/box.js:/box.js:ro`, "node:24-alpine", "node", "/box.js");
  await docker("run", "-d", "--platform", "linux/amd64", "--name", pkg, ...CLOSED, ...(process.env.ADD_HOST ? ["--add-host", process.env.ADD_HOST] : []), "--network", id, "--network-alias", HOST,
    "-p", `127.0.0.1::${HTTP_PORT}`, "-p", "127.0.0.1::443", ...(clientScript ? ["-v", `${dir}/client.sh:${clientScript}:ro`] : []), image);
  [P80, P443] = [await port(HTTP_PORT), await port(443)];

  for (const name of ["ipfs.my.ava.do", "my.ava.do", "ava.do"]) {
    const found = await docker("exec", pkg, "sh", "-c", `getent hosts ${name} || true`);
    if (found) throw Error(`${name} resolves in the test container (${found}): it could reach a real box`);
  }

  console.log("-- no certificate yet");
  await until("the page on http", httpWorks);
  const before = clientScript && (await until("the client", client));
  ok("https is refused", (await served()) === null);
  for (const [what, p] of Object.entries(BAD)) {
    serve(p);
    const r = await check();
    ok(`certificate ${what}: stays http only`, !r && (await served()) === null && (await httpWorks()));
  }
  const page = await ask(false, "/");
  ok("http sends no new header", !page.headers["content-security-policy"]);

  console.log("-- the certificate arrives (found by the package itself)");
  serve(good);
  await until("https", async () => (await served()) === print(good), Number(process.env.ARRIVES_MS || 330_000));
  const secure = await ask(true, "/");
  ok("the same page on https", secure.status === 200 && secure.body === page.body, `${secure.status} ${secure.error}`);
  ok("only the Admin may frame it", /^frame-ancestors 'self' http:\/\/my\.ava\.do http:\/\/admin\.my\.ava\.do$/.test(secure.headers["content-security-policy"]), secure.headers["content-security-policy"]);
  const asset = /(?:src|href)="(\/(?:assets|static)\/[^"]+)"/.exec(page.body)?.[1];
  const [a, b] = [await ask(false, asset), await ask(true, asset)];
  ok(`the same files on https (${asset})`, a.status === 200 && b.status === 200 && a.body === b.body);
  const tls11 = await new Promise((r) => { const s = tls.connect({ host: "127.0.0.1", port: P443, servername: HOST, rejectUnauthorized: false, maxVersion: "TLSv1.1", minVersion: "TLSv1", ciphers: "ALL:@SECLEVEL=0" }, () => { s.destroy(); r(true); }); s.on("error", () => r(false)); });
  ok("no TLS 1.1", !tls11);

  console.log("-- who may use the API and the router through it");
  const OWN = `https://${HOST}`;
  const FOREIGN = ["null", "https://evil.example", "http://evil.example", `http://${HOST}`, `${OWN}:8443`, `${OWN}.evil.example`, "https://evil.my.ava.do", "https://ipfs.my.ava.do", "https://my.ava.do", "https://admin.my.ava.do", "file://", `${OWN} `.trim() + "/"];
  const J = { "Content-Type": "application/json" };
  await until("the API behind the page", async () => (await ask(true, API_GET, { headers: { "Sec-Fetch-Site": "same-origin" } })).status === 200, 120_000);
  ok("the page reads", true);
  ok("typed address (Sec-Fetch-Site: none) reads", (await ask(true, API_GET, { headers: { "Sec-Fetch-Site": "none" } })).status === 200);
  ok("a program without browser headers reads", (await ask(true, API_GET)).status === 200);
  const write = { method: "POST", body: "{}" };
  const POST_PATH = process.env.API_POST || "/api/no-such-call";
  const own = await ask(true, POST_PATH, { ...write, headers: { ...J, Origin: OWN, "Sec-Fetch-Site": "same-origin" } });
  ok("the page writes (reaches the backend)", own.status !== 403 && own.status > 0 && own.status !== 502, own.status);
  const big = await ask(true, POST_PATH, { method: "POST", body: JSON.stringify({ x: "y".repeat(3e6) }), headers: { ...J, Origin: OWN } });
  ok("a 3 MB import is not cut off", big.status !== 413 && big.status > 0 && big.status !== 502, `${big.status} ${big.error}`);
  for (const p of [API_GET, ...GUARDED]) {
    for (const o of FOREIGN) ok(`GET ${p} from ${o}`, (await ask(true, p, { headers: { Origin: o } })).status === 403);
    for (const s of ["cross-site", "same-site"]) ok(`GET ${p} ${s} without Origin (an image, a link)`, (await ask(true, p, { headers: { "Sec-Fetch-Site": s } })).status === 403);
    ok(`GET ${p} with a rebinding Host`, (await ask(true, p, { host: "evil.example", headers: { "Sec-Fetch-Site": "same-origin" } })).status === 403);
    ok(`GET ${p} with a rebinding Host and its Origin`, (await ask(true, p, { host: "evil.example", headers: { Origin: "https://evil.example" } })).status === 403);
  }
  for (const m of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const bad = [];
    for (const o of FOREIGN) if ((await ask(true, POST_PATH, { method: m, body: "{}", headers: { ...J, Origin: o } })).status !== 403) bad.push(o);
    if ((await ask(true, POST_PATH, { method: m, body: "{}", headers: J })).status !== 403) bad.push("no Origin");
    if ((await ask(true, POST_PATH, { method: m, body: "{}", host: "evil.example", headers: { ...J, Origin: "https://evil.example" } })).status !== 403) bad.push("rebinding");
    if ((await ask(true, POST_PATH, { method: m, body: "{}", host: "172.33.0.5", headers: { ...J, Origin: "https://172.33.0.5" } })).status !== 403) bad.push("IP address");
    ok(`${m} from any other page, without Origin, with another Host`, bad.length === 0, bad.join(", "));
  }
  if (!NO_WS) {
    const w = await ws({ Origin: OWN });
    ok("/ws opens for the page, the router sees no Origin", w.status === 101 && w.headers["x-seen-origin"] === "none" && w.headers["x-seen-host"] === "wamp.my.ava.do:8080", JSON.stringify(w.headers));
    for (const o of FOREIGN) ok(`/ws from ${o}`, (await ws({ Origin: o })).status === 403);
    ok("/ws without Origin", (await ws({})).status === 403);
    ok("/ws with a rebinding Host", (await ws({ Origin: "https://evil.example" }, { host: "evil.example" })).status === 403);
    ok("/ws with a rebinding Host and the page's Origin", (await ws({ Origin: OWN }, { host: "evil.example" })).status === 403);
    ok("/ws/ and /wsx are no way in", (await ask(true, "/ws/", { headers: { ...WS, Origin: OWN } })).status !== 101 && (await ask(true, "/wsx", { headers: { ...WS, Origin: OWN } })).status !== 101);
    const viaHttp = await ask(false, "/ws", { headers: { ...WS, Origin: `http://${HOST}` } });
    ok("http has no /ws (the page, as before)", viaHttp.status === 200 && /<html/i.test(viaHttp.body), viaHttp.status);
    const held = await ws({ Origin: OWN }, { keep: true });
    let closed = false;
    held.socket.on("close", () => (closed = true));

    console.log("-- renewed while running");
    serve(renewed);
    ok("the new certificate is used", (await check()) && (await until("new", async () => (await served()) === print(renewed), 10_000)));
    ok("an open /ws connection stays open", !closed);
    held.socket.destroy();
  } else {
    console.log("-- renewed while running");
    serve(renewed);
    ok("the new certificate is used", (await check()) && (await until("new", async () => (await served()) === print(renewed), 10_000)));
  }
  if (process.env.API_PROGRAM) {
    await docker("exec", pkg, "supervisorctl", "-c", "/etc/supervisord.conf", "stop", process.env.API_PROGRAM);
    const down = await ask(true, API_GET);
    ok("backend down: the API says so (502)", down.status === 502, `${down.status} ${down.error}`);
    await docker("exec", pkg, "supervisorctl", "-c", "/etc/supervisord.conf", "start", process.env.API_PROGRAM);
  }
  const viaHttpApi = await ask(false, API_GET);
  ok("http has no /api (the page, as before)", viaHttpApi.status === 404 || /<html/i.test(viaHttpApi.body), `${viaHttpApi.status}`);
  const workers = await docker("exec", pkg, "sh", "-c", "grep -l 'nginx: master' /proc/[0-9]*/cmdline 2>/dev/null | head -1");
  ok("nginx runs", workers !== "");
  ok("checked again with nothing new: no reload", (await check()) && (await served()) === print(renewed));

  console.log("-- bad certificates while https is on: the good one stays");
  for (const [what, p] of Object.entries(BAD)) {
    serve(p);
    const r = await check();
    ok(`certificate ${what}`, !r && (await served()) === print(renewed) && (await httpWorks()));
  }
  serve(null);
  await docker("rm", "-f", box);
  ok("DAPPMANAGER down: https stays on", !(await check()) && (await served()) === print(renewed));
  if (!NO_WS) ok("router down: /ws says so (502, 504), the page stays", [502, 504].includes((await ws({ Origin: OWN })).status) && (await ask(true, "/")).status === 200);
  const third = pair("third");
  serve(third, iso);
  ok("DAPPMANAGER down, iso.ava.do has a newer one: used", (await check()) && (await until("new", async () => (await served()) === print(third), 10_000)));
  serve(null, iso);
  if (before) ok("the client was never restarted", (await client()) === before, `${before} -> ${await client()}`);

  console.log("-- restart while the DAPPMANAGER is down");
  await docker("restart", "-t", "3", pkg);
  [P80, P443] = [await port(HTTP_PORT), await port(443)];
  await until("the page on http", httpWorks);
  await until("https with the stored certificate", async () => (await served()) === print(third), 60_000);
  ok("https is back with the stored certificate", true);

  console.log("-- the stored certificate got damaged (power cut)");
  await docker("exec", pkg, "sh", "-c", ": > /etc/nginx/https-certs/page.crt; : > /etc/nginx/https-certs/page.key");
  await docker("restart", "-t", "3", pkg);
  [P80, P443] = [await port(HTTP_PORT), await port(443)];
  await until("the page on http", httpWorks);
  ok("http works, https is off", (await served()) === null);
  serve(good);
  await startBox();
  ok("https comes back with a fresh one", await until("https", async () => (await served()) === print(good), 90_000));
  if (!NO_WS) {
    await until("/ws after the router came back", async () => (await ws({ Origin: OWN })).status === 101, 40_000);
    ok("/ws works again after the router came back", true);
  }

  console.log("-- the certificate runs out and there is no new one");
  fs.writeFileSync(path.join(dir, "x.crt"), BAD.expired.crt);
  fs.writeFileSync(path.join(dir, "x.key"), BAD.expired.key);
  await docker("cp", path.join(dir, "x.crt"), `${pkg}:/etc/nginx/https-certs/page.crt`);
  await docker("cp", path.join(dir, "x.key"), `${pkg}:/etc/nginx/https-certs/page.key`);
  await docker("exec", pkg, "nginx", "-s", "reload");
  await until("the expired one", async () => (await served()) === print(BAD.expired), 10_000);
  serve(BAD.expired);
  await check();
  ok("https goes off, http works", (await until("off", async () => (await served()) === null, 10_000)) && (await httpWorks()));
  serve(good);
  ok("and on again with a new one", (await check()) && (await until("on", async () => (await served()) === print(good), 10_000)));

  console.log("-- what the package's log says");
  console.log((await docker("logs", pkg)).split("\n").filter((l) => /^https:/.test(l)).join("\n"));
} catch (e) {
  ok(`the test ran to its end`, false, e.stack);
  console.log(await docker("logs", "--tail", "40", pkg).catch(String));
} finally {
  await cleanUp();
}
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
