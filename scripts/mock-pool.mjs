// A stand-in local pool gateway, for trying the plugin in magpie before the
// real 叠号-side service exists. It accepts video tasks and completes them
// immediately with a placeholder URL; it generates nothing.
//
//   node scripts/mock-pool.mjs          # http://127.0.0.1:1412/v1
//   PORT=1413 node scripts/mock-pool.mjs
import { createServer } from "node:http";

const port = Number(process.env.PORT || 1412);
const tasks = new Map();
let next = 1;

const server = createServer((req, res) => {
  const send = (status, payload) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  console.log(`${req.method} ${req.url}`);
  if (req.url === "/v1/models") return send(200, { data: [{ id: "muse-video" }] });
  if (req.method === "POST" && (req.url === "/v1/videos" || req.url === "/v1/videos/generations")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    return req.on("end", () => {
      const id = `vid_mock_${next++}`;
      let prompt = "";
      let selection = {};
      try {
        const parsed = JSON.parse(body);
        prompt = parsed.prompt || "";
        selection = {
          pool_accounts: parsed.pool_accounts,
          pool_groups: parsed.pool_groups,
          header_accounts: req.headers["x-muse-pool-accounts"],
          header_groups: req.headers["x-muse-pool-groups"],
        };
      } catch {}
      tasks.set(id, { id, status: "completed", prompt, ...selection, url: `http://127.0.0.1:${port}/v1/videos/${id}/content` });
      send(200, { id, status: "queued" });
    });
  }
  const match = req.url.match(/^\/v1\/videos\/([^/]+)(\/content)?$/);
  if (match && tasks.has(match[1])) {
    if (match[2]) return send(200, { note: "mock gateway: no real video bytes", task: tasks.get(match[1]) });
    return send(200, tasks.get(match[1]));
  }
  return send(404, { error: { message: `mock pool has no ${req.method} ${req.url}` } });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock Muse pool gateway at http://127.0.0.1:${port}/v1`);
});
