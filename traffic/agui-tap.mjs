// AG-UI HTTP tap: reverse proxy between the browser and an AG-UI server. Streams
// responses through unchanged and logs each request body and each SSE frame.
// usage: node agui-tap.mjs <listen-port> <target-origin> <out.jsonl>
// lines: {"t", "id", "dir": "req", method, path, body}
//        {"t", "id", "dir": "res", status, frame}   one per SSE frame (or whole body if not SSE)
//        {"t", "id", "dir": "close", by: "client"|"server"}
import http from "node:http";
import { appendFileSync } from "node:fs";
import { scrub } from "./scrub.mjs";

const [port, target, out] = process.argv.slice(2);
const log = (o) => appendFileSync(out, scrub(JSON.stringify({ t: Date.now(), ...o })) + "\n");
let next = 0;

http.createServer((req, res) => {
  const id = ++next;
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    if (req.method !== "OPTIONS") log({ id, dir: "req", method: req.method, path: req.url.replace(/^\/agent(?=\/)/, ""), body: body || null }); // the agent's own routes
    const up = http.request(new URL(req.url, target), { method: req.method, headers: req.headers }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers);
      const sse = String(ur.headers["content-type"] ?? "").startsWith("text/event-stream");
      let buf = "";
      ur.on("data", (c) => {
        res.write(c);
        buf += c;
        if (!sse) return;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (req.method !== "OPTIONS") log({ id, dir: "res", status: ur.statusCode, frame });
        }
      });
      ur.on("end", () => {
        if (req.method !== "OPTIONS") {
          if (!sse && buf) log({ id, dir: "res", status: ur.statusCode, frame: buf });
          log({ id, dir: "close", by: "server" });
        }
        res.end();
      });
    });
    up.on("error", () => res.destroy());
    // Browser Stop = client disconnect; pass it on so the server sees it too.
    res.on("close", () => { if (!res.writableEnded) { log({ id, dir: "close", by: "client" }); up.destroy(); } });
    up.end(body);
  });
}).listen(Number(port), "127.0.0.1");
