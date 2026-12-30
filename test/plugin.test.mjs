import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { MuseVideoPoolPlugin, _internal } from "../index.mjs";

test("normalizeBaseUrl adds /v1 and falls back on junk", () => {
  assert.equal(_internal.normalizeBaseUrl("http://127.0.0.1:1412"), "http://127.0.0.1:1412/v1");
  assert.equal(_internal.normalizeBaseUrl("http://127.0.0.1:1412/v1/"), "http://127.0.0.1:1412/v1");
  assert.equal(_internal.normalizeBaseUrl("not a url"), _internal.DEFAULT_BASE);
  assert.equal(_internal.normalizeBaseUrl(""), _internal.DEFAULT_BASE);
});

test("rewriteRequest maps magpie video routes onto the gateway", () => {
  const cfg = _internal.resolveConfig(
    { type: "api", key: "k", metadata: { baseUrl: "http://127.0.0.1:9999", videoPath: "videos/generations" } },
    {},
  );
  assert.equal(cfg.baseUrl, "http://127.0.0.1:9999/v1");
  assert.deepEqual(
    _internal.rewriteRequest("http://127.0.0.1:9999/v1/videos", cfg),
    { url: "http://127.0.0.1:9999/v1/videos/generations", kind: "video" },
  );
  assert.deepEqual(
    _internal.rewriteRequest("http://127.0.0.1:9999/v1/videos/abc/content", cfg),
    { url: "http://127.0.0.1:9999/v1/videos/abc/content", kind: "video" },
  );
  assert.equal(_internal.rewriteRequest("http://127.0.0.1:9999/v1/chat/completions", cfg).kind, "chat");
});

test("seed model declares video output for magpie's model kinds", () => {
  const model = _internal.seedModel();
  assert.equal(model.capabilities.output.video, true);
  assert.deepEqual(model.modalities.output, ["video"]);
});

test("extractChatPrompt takes the last user text and a reference image", () => {
  const { prompt, image } = _internal.extractChatPrompt({
    messages: [
      { role: "system", content: "ignore me" },
      {
        role: "user",
        content: [
          { type: "text", text: "a cat surfing" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        ],
      },
    ],
  });
  assert.equal(prompt, "a cat surfing");
  assert.equal(image, "data:image/png;base64,AA");
});

test("end to end against a mock pool gateway: models, video create/poll, chat translation", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} auth=${req.headers.authorization}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") {
      return res.end(JSON.stringify({ data: [{ id: "muse-video" }, { id: "muse-chat" }] }));
    }
    if (req.method === "POST" && req.url === "/v1/videos") {
      let body = "";
      req.on("data", (c) => (body += c));
      return req.on("end", () => {
        seen.push(`create-body=${body}`);
        res.end(JSON.stringify({ id: "vid_1", status: "queued" }));
      });
    }
    if (req.url === "/v1/videos/vid_1") {
      return res.end(JSON.stringify({ id: "vid_1", status: "completed", url: "http://example.test/v.mp4" }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "nope" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const auth = { type: "api", key: "pool-key", metadata: { baseUrl: base, videoPath: "videos" } };

  const hooks = await MuseVideoPoolPlugin({}, { waitMs: 10000 });
  const cfg = {};
  await hooks.config(cfg);
  assert.ok(cfg.provider["muse-video-pool"].models["muse-video"]);

  const models = await hooks.provider.models(cfg.provider["muse-video-pool"], { auth });
  assert.deepEqual(Object.keys(models), ["muse-video"]);

  const loader = await hooks.auth.loader(async () => auth);
  assert.equal(loader.baseURL, base);

  const created = await loader.fetch(`${base}/videos`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-caller-agent": "codex" },
    body: JSON.stringify({ model: "muse-video", prompt: "waves" }),
  });
  assert.equal((await created.json()).id, "vid_1");

  const chat = await loader.fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "muse-video",
      messages: [{ role: "user", content: "a lighthouse at dusk" }],
    }),
  });
  const chatPayload = await chat.json();
  assert.match(chatPayload.choices[0].message.content, /Video ready: http:\/\/example\.test\/v\.mp4/);
  assert.equal(chatPayload.muse_video_pool.status, "completed");

  assert.ok(seen.some((line) => line.includes("auth=Bearer pool-key")));
  assert.ok(seen.some((line) => line.includes("a lighthouse at dusk")));

  const usage = await hooks.auth.usage(async () => auth);
  assert.equal(usage.plan, "Local Muse pool");
  assert.equal(usage.error, undefined);
});

test("usage reports a stopped gateway plainly instead of throwing", async () => {
  const hooks = await MuseVideoPoolPlugin({}, {});
  const usage = await hooks.auth.usage(async () => ({
    type: "api",
    key: "k",
    metadata: { baseUrl: "http://127.0.0.1:9/v1" },
  }));
  assert.match(usage.error, /还没识别到桥版叠号/);
});

test("auto-discovery finds a local 叠号 Magpie bridge and prefers it over the default gateway", async (t) => {
  const bridge = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/magpie/health") {
      return res.end(JSON.stringify({ app: "diehao", kind: "magpie-bridge", version: "0.8.0", accounts: [{ alias: "小号一", provider: "muse", topic: "magpie-muse" }] }));
    }
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "muse-video" }] }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  t.after(() => bridge.close());
  const port = bridge.address().port;
  const ports = { magpieBridge: port, browserBridge: 9, localMcp: 9 };

  const found = await _internal.discoverLocalDiehao({ ports });
  assert.equal(found.running, true);
  assert.equal(found.magpieBridge.baseUrl, `http://127.0.0.1:${port}/v1`);
  assert.equal(found.magpieBridge.accounts[0].topic, "magpie-muse");

  const hooks = await MuseVideoPoolPlugin({}, { discoveryPorts: ports });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "k", metadata: {} }));
  assert.equal(loader.baseURL, `http://127.0.0.1:${port}/v1`);

  // An explicitly configured gateway always wins over discovery.
  const explicit = await MuseVideoPoolPlugin({}, { discoveryPorts: ports, baseUrl: "http://127.0.0.1:1412/v1" });
  const explicitLoader = await explicit.auth.loader(async () => ({ type: "api", key: "k", metadata: {} }));
  assert.equal(explicitLoader.baseURL, "http://127.0.0.1:1412/v1");
});

test("auto-discovery reports nothing when no 叠号 is listening", async () => {
  const found = await _internal.discoverLocalDiehao({
    ports: { magpieBridge: 9, browserBridge: 9, localMcp: 9 },
  });
  assert.equal(found.running, false);
  assert.equal(found.magpieBridge, undefined);
});

test("user picks pool accounts and 叠号 groups at sign-in; selection reaches the gateway", async (t) => {
  assert.deepEqual(_internal.parseSelection("小号一, @视频组 group:备用组 分组：夜班组 小号二"), {
    accounts: ["小号一", "小号二"],
    groups: ["视频组", "备用组", "夜班组"],
  });

  let seen;
  const gateway = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "muse-video" }] }));
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = { headers: req.headers, body: JSON.parse(body || "{}") };
      res.end(JSON.stringify({ id: "vid_sel", status: "completed", url: "http://x/v.mp4" }));
    });
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => gateway.close());
  const base = `http://127.0.0.1:${gateway.address().port}/v1`;

  const hooks = await MuseVideoPoolPlugin({}, { baseUrl: base, accounts: "小号一, @视频组" });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "k", metadata: {} }));
  await loader.fetch(`${base}/videos`, { method: "POST", body: JSON.stringify({ prompt: "cat" }) });
  assert.equal(decodeURIComponent(seen.headers["x-muse-pool-accounts"]), "小号一");
  assert.equal(decodeURIComponent(seen.headers["x-muse-pool-groups"]), "视频组");

  // Chat-shaped requests carry the same selection in the create body.
  await loader.fetch(`${base}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "a cat" }] }),
  });
  assert.deepEqual(seen.body.pool_accounts, ["小号一"]);
  assert.deepEqual(seen.body.pool_groups, ["视频组"]);

  // Sign-in prompt stores the pick; empty gateway address stays empty so
  // auto-discovery of 叠号 still works after login.
  const method = hooks.auth.methods[0];
  // No bridge discovered: no account text box at all, sign-in goes straight through.
  assert.deepEqual(method.prompts, []);
  assert.equal(method.keyless, true);
  assert.equal(method.placeholder, undefined);
  const saved = await method.authorize({ accounts: "小号一,@视频组" });
  assert.equal(saved.key, "local");
  assert.equal(saved.metadata.baseUrl, "");
  assert.equal(saved.metadata.accounts, "小号一,@视频组");
});

test("provider sign-in shows an account dropdown from the local 叠号 bridge", async (t) => {
  const bridge = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/magpie/health") {
      return res.end(JSON.stringify({
        app: "diehao",
        kind: "magpie-bridge",
        version: "0.8.0",
        accounts: [
          { alias: "小号一", provider: "muse", topic: "magpie-muse" },
          { alias: "小号二", provider: "muse", topic: "magpie-muse" },
        ],
        groups: [{ name: "视频组", members: ["小号一", "小号二"] }],
      }));
    }
    res.end(JSON.stringify({ data: [{ id: "muse-video" }] }));
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  t.after(() => bridge.close());
  const ports = { magpieBridge: bridge.address().port, browserBridge: 9, localMcp: 9 };

  const hooks = await MuseVideoPoolPlugin({}, { discoveryPorts: ports });
  const picker = hooks.auth.methods[0].prompts.find((p) => p.key === "accounts");
  assert.equal(picker.type, "select");
  assert.deepEqual(
    picker.options.map((o) => o.value),
    ["", "@视频组", "小号一", "小号二", "__custom__"],
  );

  const method = hooks.auth.methods[0];
  const pickedGroup = await method.authorize({ key: "k", baseUrl: "", accounts: "@视频组" });
  assert.equal(pickedGroup.metadata.accounts, "@视频组");
  const pickedCustom = await method.authorize({
    key: "k",
    baseUrl: "",
    accounts: "__custom__",
    customAccounts: "小号二, @视频组",
  });
  assert.equal(pickedCustom.metadata.accounts, "小号二,@视频组");
});

test("long video is split by per-account caps, coordinated, and assembled for the agent", async (t) => {
  assert.deepEqual(
    _internal.planSegments({
      seconds: 75,
      accounts: [
        { alias: "甲", maxVideoSeconds: 30 },
        { alias: "乙", maxVideoSeconds: 15 },
      ],
    }).map((s) => [s.start, s.end, s.account]),
    [[0, 30, "甲"], [30, 45, "乙"], [45, 75, "甲"]],
  );
  assert.equal(_internal.parseDurationSeconds({}, "做一个90秒的视频"), 90);

  const creates = [];
  const gateway = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      if (req.url === "/magpie/health") {
        return res.end(JSON.stringify({
          app: "diehao", kind: "magpie-bridge", queue: 1,
          accounts: [
            { alias: "甲", provider: "muse", ready: true, maxVideoSeconds: 30, quotaPercent: 40 },
            { alias: "乙", provider: "muse", ready: true, busy: true, maxVideoSeconds: 30, quotaPercent: 80 },
          ],
          groups: [],
        }));
      }
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "muse-video" }] }));
      if (req.url === "/v1/videos/assemble") {
        assert.equal(parsed.segment_ids.length, 3);
        return res.end(JSON.stringify({ id: "vid_full", status: "completed", url: "http://x/full.mp4" }));
      }
      if (req.url === "/v1/videos") {
        creates.push(parsed);
        return res.end(JSON.stringify({
          id: `vid_seg_${parsed.segment.index}`,
          status: "completed",
          url: `http://x/seg${parsed.segment.index}.mp4`,
        }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => gateway.close());
  const port = gateway.address().port;
  const ports = { magpieBridge: port, browserBridge: 9, localMcp: 9 };
  // Point the gateway base at the same mock server for /v1 routes.
  const hooks = await MuseVideoPoolPlugin(
    { magpie: { cardActions: true, load() {}, tag() {} } },
    { discoveryPorts: ports },
  );
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "k", metadata: {} }));
  const res = await loader.fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      seconds: 75,
      messages: [{ role: "user", content: "一只猫在月球上散步" }],
    }),
  });
  const payload = await res.json();
  assert.equal(creates.length, 3);
  assert.deepEqual(creates.map((c) => c.seconds).sort((a, b) => a - b), [15, 30, 30]);
  assert.ok(creates.every((c) => /协调性要求/.test(c.prompt)));
  assert.equal(payload.muse_video_pool.assembled.url, "http://x/full.mp4");
  assert.match(payload.choices[0].message.content, /assembled/);

  const usage = await hooks.auth.usage(async () => ({ type: "api", key: "k", metadata: {} }));
  assert.equal(usage.windows.length, 2);
  assert.equal(usage.windows[0].used, 40);
  assert.ok(usage.actions.some((a) => a.id === "pool-status"));
  const status = await hooks.auth.action(async () => ({ type: "api", key: "k", metadata: {} }), null, { id: "pool-status" });
  assert.match(status.message, /号池 2 个账号/);
});

test("zero-copy pairing file connects magpie to 叠号 without copying a token", async (t) => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/magpie-pairing-`);
  const file = `${dir}/magpie-bridge.json`;
  await writeFile(file, JSON.stringify({ port: 19733, token: "pair-token" }));
  const pairing = await _internal.readPairingFile({ pairingFile: file });
  assert.equal(pairing.baseUrl, "http://127.0.0.1:19733/v1");
  assert.equal(pairing.token, "pair-token");
});

test("future bridge (apiVersion 2, unknown fields) still discovers", async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      app: "diehao", kind: "magpie-bridge", apiVersion: 2, version: "9.9.9",
      capabilities: { assemble: true, teleport: true }, brandNewField: { x: 1 },
      queue: 0,
      accounts: [{ alias: "小号一", provider: "muse", ready: true, busy: false, maxVideoSeconds: 30, futureField: 1 }],
      groups: [],
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;
  const found = await _internal.discoverLocalDiehao({ ports: { magpieBridge: port, browserBridge: 1, localMcp: 1 } });
  assert.equal(found.magpieBridge.apiVersion, 2);
  assert.equal(found.magpieBridge.accounts[0].alias, "小号一");
});

test("bridge installer adds marked folder into diehao dir and uninstall removes only it", async (t) => {
  const { mkdtemp, writeFile, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { installBridge, uninstallBridge } = await import("../scripts/bridge-installer.mjs");
  const diehao = await mkdtemp(`${tmpdir()}/diehao-`);
  await writeFile(`${diehao}/叠号.exe`, "original");
  const src = await mkdtemp(`${tmpdir()}/bridge-src-`);
  await writeFile(`${src}/叠号-Magpie桥版.exe`, "bridge");
  const { target } = await installBridge({ diehaoDir: diehao, bridgeSourceDir: src });
  assert.ok((await readdir(target)).includes(".magpie-bridge-manifest.json"));
  assert.ok((await readdir(target)).includes("叠号-Magpie桥版.exe"));
  await uninstallBridge({ diehaoDir: diehao });
  assert.deepEqual(await readdir(diehao), ["叠号.exe"]);
});

test("pasted diehao paths normalize: quotes, exe path, subfolder", async (t) => {
  const { mkdtemp, writeFile, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { normalizeDiehaoDir } = await import("../scripts/bridge-installer.mjs");
  const root = await mkdtemp(`${tmpdir()}/diehao-root-`);
  await writeFile(`${root}/叠号.exe`, "x");
  await mkdir(`${root}/resources`);
  assert.equal(await normalizeDiehaoDir(`"${root}"`), root);
  assert.equal(await normalizeDiehaoDir(`${root}/叠号.exe`), root);
  assert.equal(await normalizeDiehaoDir(`${root}/resources/`), root);
});

test("one-click bridge: downloads release zip, extracts, launches; existing bridge launches directly", async () => {
  const { mkdtemp, writeFile, mkdir, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { oneClickInstallAndLaunch, bridgeAssetUrl } = await import("../scripts/bridge-installer.mjs");
  assert.match(bridgeAssetUrl("win32"), /releases\/download\/v0\.2\.0\/magpie-bridge-payload-windows\.zip$/);
  assert.match(bridgeAssetUrl("darwin"), /magpie-bridge-payload-macos\.zip$/);
  const diehao = await mkdtemp(`${tmpdir()}/diehao-oneclick-`);
  await writeFile(`${diehao}/叠号.exe`, "original");
  let fetched = "";
  const fetchImpl = async (url) => { fetched = url; return { ok: true, arrayBuffer: async () => new TextEncoder().encode("zip").buffer }; };
  const execImpl = async (cmd, args) => {
    // simulate Expand-Archive: last arg pair carries destination in script; create payload in target
    const dest = `${diehao}/magpie-bridge`;
    await mkdir(dest, { recursive: true });
    await writeFile(`${dest}/叠号-Magpie桥版.exe`, "bridge");
    await writeFile(`${dest}/sing-box.exe`, "sidecar");
  };
  const launched = [];
  const spawnImpl = (exe) => { launched.push(exe); return { unref() {} }; };
  const r = await oneClickInstallAndLaunch({ diehaoDir: diehao, platform: "win32", fetchImpl, execImpl, spawnImpl });
  assert.equal(r.downloaded, true);
  assert.match(fetched, /v0\.2\.0/);
  assert.match(r.executable, /叠号-Magpie桥版\.exe$/);
  assert.deepEqual(launched, [r.executable]);
  assert.ok((await readdir(r.target)).includes(".magpie-bridge-manifest.json"));
  assert.match(r.message, /先关掉原版叠号/);
  // second click: no download, direct launch
  let fetched2 = false;
  const r2 = await oneClickInstallAndLaunch({ diehaoDir: diehao, platform: "win32",
    fetchImpl: async () => { fetched2 = true; throw new Error("should not download"); }, execImpl, spawnImpl });
  assert.equal(r2.downloaded, false);
  assert.equal(fetched2, false);
  assert.equal(launched.length, 2);
});
