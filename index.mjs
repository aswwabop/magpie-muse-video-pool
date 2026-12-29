// magpie-muse-video-pool
//
// A magpie / OpenCode provider plugin. It does not sign in to muse.ai and
// it never reads browser cookies: the account pool lives in a local gateway
// on the same machine (the 叠号-side service, or any OpenAI-compatible
// gateway the user runs), and this plugin presents that gateway to magpie
// as one provider whose model generates video. magpie then offers the model
// to every agent it manages, with its own multi-account failover on top:
// sign in more than once with different gateway addresses/keys and magpie
// rotates between them.
//
// Upstream contract (OpenAI videos shape):
//   POST {base}/videos                 -> { id, status, ... }
//   GET  {base}/videos/{id}            -> { id, status, ... }
//   GET  {base}/videos/{id}/content    -> video bytes
//   GET  {base}/models                 -> { data: [{ id }] }
// Gateways that create at /videos/generations instead are supported via the
// "videoPath" sign-in choice / plugin option.

const PROVIDER = "muse-video-pool";
const DEFAULT_BASE = "http://127.0.0.1:1412/v1";
const SEED_MODEL_ID = "muse-video";

function normalizeBaseUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return DEFAULT_BASE;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return DEFAULT_BASE;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_BASE;
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!/\/v1$/.test(url.pathname)) url.pathname = `${url.pathname}/v1`.replace(/^\/\//, "/");
  return url.toString().replace(/\/+$/, "");
}

// The user picks which pool accounts this sign-in may use: a comma/space
// separated list of 叠号 account aliases (or uuids), and/or 叠号 groups
// written as "@组名" (or "group:组名" / "分组：组名"). A group expands on
// the 叠号 side to its Muse members. Empty means "every account the user
// joined into the pool on the 叠号 side".
function parseAccounts(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? "").split(/[,，\s]+/);
  return [...new Set(list.map((a) => String(a).trim()).filter(Boolean))];
}

function parseSelection(raw) {
  const accounts = [];
  const groups = [];
  for (const token of parseAccounts(raw)) {
    const group = token.match(/^(?:@|group:|分组[:：])(.+)$/i);
    if (group) groups.push(group[1].trim());
    else accounts.push(token);
  }
  return { accounts: [...new Set(accounts)], groups: [...new Set(groups)] };
}

function resolveConfig(auth, options) {
  const meta = auth?.metadata ?? {};
  const baseUrl = normalizeBaseUrl(
    meta.baseUrl || options?.baseUrl || process.env.MUSE_VIDEO_POOL_BASE_URL || DEFAULT_BASE,
  );
  const videoPath =
    meta.videoPath || options?.videoPath || process.env.MUSE_VIDEO_POOL_VIDEO_PATH || "videos";
  const waitMs = Number(options?.waitMs ?? process.env.MUSE_VIDEO_POOL_WAIT_MS ?? 180000);
  return {
    baseUrl,
    // True when the user (or the environment) named a gateway explicitly;
    // only the built-in default is eligible for auto-discovery below.
    explicitBase: Boolean(meta.baseUrl || options?.baseUrl || process.env.MUSE_VIDEO_POOL_BASE_URL),
    discoveryPorts: options?.discoveryPorts,
    options,
    ...parseSelection(
      meta.accounts || options?.accounts || process.env.MUSE_VIDEO_POOL_ACCOUNTS,
    ),
    videoPath: videoPath === "videos/generations" ? "videos/generations" : "videos",
    waitMs: Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : 180000,
    segmentSeconds: Number(options?.segmentSeconds ?? process.env.MUSE_VIDEO_POOL_SEGMENT_SECONDS ?? 30) || 30,
    apiKey: auth?.type === "api" ? auth.key : auth?.access,
  };
}

// Auto-discovery of 叠号 (diehao) on this machine. The plugin host runs on
// the same computer as magpie, so loopback probes can find:
//   - the 叠号 Magpie bridge (planned, port 19733): GET /magpie/health
//     answers JSON naming the app, and serves the OpenAI videos API at /v1;
//   - 叠号's browser bridge (default port 17865): GET /health answers "ok";
//   - 叠号's local MCP server (default port 19732): POST /mcp initialize
//     names serverInfo "diehao-desktop" (or 401 when a token is set).
// The last two only prove 叠号 is running; only the Magpie bridge can serve
// video tasks. Nothing here reads account data or credentials.
const DIEHAO_PORTS = { magpieBridge: 19733, browserBridge: 17865, localMcp: 19732 };

// Zero-copy pairing: when the user turns the bridge on, 叠号 writes
// magpie-bridge.json {port, token} into its own app-data folder. The plugin
// (running in magpie on the same machine) reads it, so the user never has
// to copy a token or type an address: open 叠号, flip the switch, then in
// magpie's provider page just pick accounts. Manual key/address still win.
function pairingFileCandidates(options) {
  if (options?.pairingFile || process.env.MUSE_VIDEO_POOL_PAIRING_FILE) {
    return [options?.pairingFile || process.env.MUSE_VIDEO_POOL_PAIRING_FILE];
  }
  const id = "com.ldjx.accountmanager";
  const home = process.env.HOME || "";
  return [
    process.env.APPDATA ? `${process.env.APPDATA}\\${id}\\magpie-bridge.json` : undefined,
    home ? `${home}/Library/Application Support/${id}/magpie-bridge.json` : undefined,
    home ? `${home}/.local/share/${id}/magpie-bridge.json` : undefined,
    process.env.XDG_DATA_HOME ? `${process.env.XDG_DATA_HOME}/${id}/magpie-bridge.json` : undefined,
  ].filter(Boolean);
}

async function readPairingFile(options) {
  for (const path of pairingFileCandidates(options)) {
    try {
      const { readFile } = await import("node:fs/promises");
      const payload = JSON.parse(await readFile(path, "utf8"));
      if (payload && (payload.port || payload.baseUrl)) {
        return {
          baseUrl: normalizeBaseUrl(payload.baseUrl || `http://127.0.0.1:${payload.port}/v1`),
          token: payload.token || undefined,
          path,
        };
      }
    } catch {}
  }
  return undefined;
}

async function probe(url, init, fetchImpl, timeoutMs = 1200) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return undefined;
  }
}

async function discoverLocalDiehao({ ports, fetchImpl = fetch } = {}) {
  const p = { ...DIEHAO_PORTS, ...(ports ?? {}) };
  const found = { magpieBridge: undefined, browserBridge: false, localMcp: false };
  const [bridge, browser, mcp] = await Promise.all([
    probe(`http://127.0.0.1:${p.magpieBridge}/magpie/health`, {}, fetchImpl),
    probe(`http://127.0.0.1:${p.browserBridge}/health`, {}, fetchImpl),
    probe(
      `http://127.0.0.1:${p.localMcp}/mcp`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "magpie-muse-video-pool", version: "0.1.0" } },
        }),
      },
      fetchImpl,
    ),
  ]);
  if (bridge?.ok) {
    const payload = await bridge.json().catch(() => undefined);
    if (payload?.app === "diehao" && payload?.kind === "magpie-bridge") {
      found.magpieBridge = {
        baseUrl: `http://127.0.0.1:${p.magpieBridge}/v1`,
        version: payload.version,
        apiVersion: payload.apiVersion ?? 1,
        capabilities: payload.capabilities ?? {},
        accounts: Array.isArray(payload.accounts) ? payload.accounts : [],
        groups: Array.isArray(payload.groups) ? payload.groups : [],
      };
    }
  }
  if (browser?.ok && (await browser.text().catch(() => "")).trim() === "ok") {
    found.browserBridge = true;
  }
  if (mcp) {
    if (mcp.status === 401) found.localMcp = "token-required";
    else if (mcp.ok) {
      const payload = await mcp.json().catch(() => undefined);
      if (payload?.result?.serverInfo?.name === "diehao-desktop") found.localMcp = true;
    }
  }
  found.running = Boolean(found.magpieBridge || found.browserBridge || found.localMcp);
  return found;
}

let discoveryCache;
async function resolveDiscoveredConfig(cfg, fetchImpl = fetch) {
  if (cfg.explicitBase) return cfg;
  const pairing = await readPairingFile(cfg.options);
  if (pairing) {
    const found = await discoverLocalDiehao({ ports: cfg.discoveryPorts, fetchImpl }).catch(() => undefined);
    return {
      ...cfg,
      baseUrl: pairing.baseUrl,
      apiKey: cfg.apiKey && cfg.apiKey !== "local" ? cfg.apiKey : pairing.token,
      paired: true,
      discovered: found,
    };
  }
  const now = Date.now();
  const cacheKey = JSON.stringify(cfg.discoveryPorts ?? {});
  if (!discoveryCache || discoveryCache.key !== cacheKey || now - discoveryCache.at > 30000) {
    discoveryCache = { at: now, key: cacheKey, result: await discoverLocalDiehao({ ports: cfg.discoveryPorts, fetchImpl }) };
  }
  const found = discoveryCache.result;
  if (found.magpieBridge) {
    return { ...cfg, baseUrl: found.magpieBridge.baseUrl, discovered: found };
  }
  return { ...cfg, discovered: found };
}

function seedModel(id = SEED_MODEL_ID) {
  return {
    id,
    name: id === SEED_MODEL_ID ? "Muse Video (local pool)" : id,
    limit: { context: 32000, output: 4096 },
    reasoning: false,
    tool_call: false,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["video"] },
    capabilities: {
      reasoning: false,
      toolcall: false,
      attachment: true,
      input: { text: true, image: true },
      output: { video: true },
    },
    api: { id, url: DEFAULT_BASE, npm: "@ai-sdk/openai-compatible" },
  };
}

function configModel(id = SEED_MODEL_ID) {
  const m = seedModel(id);
  return {
    name: m.name,
    limit: m.limit,
    reasoning: false,
    tool_call: false,
    attachment: true,
    modalities: m.modalities,
    capabilities: m.capabilities,
  };
}

// Map a request magpie sends to this provider onto the upstream gateway.
// Returns { url, kind } where kind is "video" | "chat" | "models" | "other".
function rewriteRequest(input, cfg) {
  const incoming = new URL(String(input));
  const path = incoming.pathname.replace(/\/+$/, "") || "/";
  const base = new URL(cfg.baseUrl);
  const join = (suffix) => {
    const u = new URL(base.toString());
    u.pathname = `${base.pathname.replace(/\/+$/, "")}/${suffix.replace(/^\/+/, "")}`;
    u.search = incoming.search;
    return u.toString();
  };
  if (/\/videos\/generations$/.test(path)) return { url: join(cfg.videoPath), kind: "video" };
  const videoMatch = path.match(/\/videos\/([^/]+)(\/content)?$/);
  if (videoMatch) {
    const suffix =
      cfg.videoPath === "videos/generations"
        ? `videos/${videoMatch[1]}${videoMatch[2] ?? ""}`
        : `videos/${videoMatch[1]}${videoMatch[2] ?? ""}`;
    return { url: join(suffix), kind: "video" };
  }
  if (/\/videos$/.test(path)) return { url: join(cfg.videoPath), kind: "video" };
  if (/\/chat\/completions$/.test(path)) return { url: join(cfg.videoPath), kind: "chat" };
  if (/\/models$/.test(path)) return { url: join("models"), kind: "models" };
  // Anything else: keep the tail after /v1/ and forward it unchanged.
  const tail = path.replace(/^.*\/v1\//, "");
  return { url: join(tail), kind: "other" };
}

function extractChatPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let prompt = "";
  let image;
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === "string") {
      if (message.role === "user") prompt = content;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string" && message.role === "user") {
        prompt = part.text;
      }
      const url = part?.image_url?.url || part?.image || part?.url;
      if (typeof url === "string" && (part?.type === "image_url" || part?.type === "image")) {
        image = url;
      }
    }
  }
  return { prompt: prompt.trim(), image };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status, message) {
  return jsonResponse({ error: { message, type: "muse_video_pool_error", code: status } }, status);
}

async function readJson(response) {
  try {
    return await response.clone().json();
  } catch {
    return undefined;
  }
}

function videoIdOf(payload) {
  return payload?.id || payload?.task_id || payload?.taskId || payload?.data?.id;
}

function videoStatusOf(payload) {
  return String(payload?.status || payload?.state || payload?.data?.status || "").toLowerCase();
}

function videoUrlOf(payload, cfg, id) {
  return (
    payload?.url ||
    payload?.video_url ||
    payload?.content_url ||
    payload?.data?.url ||
    payload?.output?.url ||
    (id ? `${cfg.baseUrl}/videos/${encodeURIComponent(id)}/content` : undefined)
  );
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });


// ---- Long-video segment coordination -------------------------------------
// One Muse account may only make e.g. 30s per video. A longer request is
// split into segments that each fit one account's cap, assigned across the
// selected accounts/groups in parallel, with a shared continuity brief so
// characters, style and story stay consistent; the bridge then edits the
// segments together (concat/transitions/audio) and the agent page shows
// the single assembled video, with the segment list kept for inspection.
function parseDurationSeconds(body, prompt) {
  const direct = Number(body?.seconds ?? body?.duration ?? body?.duration_seconds);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = String(prompt ?? "").match(/(\d+(?:\.\d+)?)\s*(?:秒|s\b|seconds?\b)/i);
  return m ? Number(m[1]) : undefined;
}

function planSegments({ seconds, accounts = [], segmentSeconds = 30 }) {
  const caps = (accounts.length ? accounts : [{ alias: undefined, maxVideoSeconds: segmentSeconds }])
    .map((a) => ({
      alias: a.alias,
      cap: Math.max(1, Number(a.maxVideoSeconds) || segmentSeconds),
    }))
    .sort((x, y) => y.cap - x.cap);
  const segments = [];
  let start = 0;
  let turn = 0;
  while (start < seconds) {
    const account = caps[turn % caps.length];
    const duration = Math.min(account.cap, seconds - start);
    segments.push({
      index: segments.length + 1,
      start,
      end: start + duration,
      duration,
      account: account.alias,
    });
    start += duration;
    turn += 1;
  }
  return segments.map((seg) => ({ ...seg, total: segments.length }));
}

function segmentPrompt(prompt, seg, totalSeconds) {
  return [
    prompt,
    "",
    `[分段 ${seg.index}/${seg.total} · 全片 ${totalSeconds} 秒，本段 ${seg.start}-${seg.end} 秒，时长 ${seg.duration} 秒]`,
    "协调性要求：与全片其他分段保持同一角色外观、服装、场景风格、色调与叙事连续性；" +
      (seg.index === 1
        ? "本段是开场，建立角色与场景。"
        : "本段承接上一段结尾的动作与情绪，不要重复上一段内容。") +
      (seg.index === seg.total ? "本段是结尾，给出完整收束。" : "本段结尾留自然衔接点，不要提前收尾。"),
  ].join("\n");
}

async function createAndWaitVideo({ cfg, headers, createBody, signal, fetchImpl }) {
  const created = await fetchImpl(`${cfg.baseUrl}/${cfg.videoPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(createBody),
    signal,
  });
  const createdPayload = await readJson(created);
  if (!created.ok) {
    throw new Error(createdPayload?.error?.message || `Local Muse pool gateway answered ${created.status}.`);
  }
  const id = videoIdOf(createdPayload);
  let payload = createdPayload;
  const deadline = Date.now() + cfg.waitMs;
  while (
    id &&
    !["completed", "succeeded", "success", "done", "failed", "error", "cancelled"].includes(videoStatusOf(payload)) &&
    Date.now() < deadline
  ) {
    const polled = await fetchImpl(`${cfg.baseUrl}/videos/${encodeURIComponent(id)}`, { headers, signal });
    payload = (await readJson(polled)) ?? payload;
    if (!polled.ok) break;
    if (!["completed", "succeeded", "success", "done", "failed", "error", "cancelled"].includes(videoStatusOf(payload))) {
      await sleep(3000, signal);
    }
  }
  return { id, status: videoStatusOf(payload) || "queued", url: videoUrlOf(payload, cfg, id), payload };
}

// A chat-shaped request to a video model: create the video, wait for it
// (bounded), and answer as an assistant message carrying the result. This
// lets agents that only speak chat completions still use the pool.
async function chatToVideo({ cfg, headers, body, signal, fetchImpl }) {
  const { prompt, image } = extractChatPrompt(body);
  if (!prompt && !image) return errorResponse(400, "No prompt found in the chat messages.");
  const baseBody = {
    ...(cfg.accounts.length ? { pool_accounts: cfg.accounts } : {}),
    ...(cfg.groups.length ? { pool_groups: cfg.groups } : {}),
    model: body?.model || SEED_MODEL_ID,
    prompt: prompt || "Animate this image.",
    ...(image ? { input_reference: image } : {}),
    ...(body?.size ? { size: body.size } : {}),
  };
  const seconds = parseDurationSeconds(body, prompt);
  const joined = cfg.discovered?.magpieBridge?.accounts ?? [];
  const selected = joined.filter(
    (a) => !cfg.accounts.length || cfg.accounts.includes(a.alias),
  );
  const maxCap = Math.max(cfg.segmentSeconds, ...selected.map((a) => Number(a.maxVideoSeconds) || 0));

  // Single segment: the common path.
  if (!seconds || seconds <= maxCap) {
    try {
      const r = await createAndWaitVideo({
        cfg, headers, signal, fetchImpl,
        createBody: { ...baseBody, ...(seconds ? { seconds } : {}) },
      });
      const done = ["completed", "succeeded", "success", "done"].includes(r.status);
      return jsonResponse({
        id: `chatcmpl-${r.id ?? Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: baseBody.model,
        choices: [{ index: 0, message: { role: "assistant", content: done ? `Video ready: ${r.url}` : `Video task ${r.id ?? "(no id)"} is ${r.status}. Poll GET ${cfg.baseUrl}/videos/${r.id ?? ""} or ask again with the task id.` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        muse_video_pool: { task_id: r.id, status: r.status, url: r.url },
      });
    } catch (err) {
      return errorResponse(502, err.message);
    }
  }

  // Long video: split by per-account caps, run segments across accounts in
  // parallel, then ask the bridge to edit them into one video for the agent.
  const plan = planSegments({ seconds, accounts: selected, segmentSeconds: cfg.segmentSeconds });
  const results = await Promise.all(
    plan.map(async (seg) => {
      try {
        const r = await createAndWaitVideo({
          cfg, headers, signal, fetchImpl,
          createBody: {
            ...baseBody,
            prompt: segmentPrompt(baseBody.prompt, seg, seconds),
            seconds: seg.duration,
            segment: { index: seg.index, total: seg.total, start: seg.start, end: seg.end },
            ...(seg.account ? { account: seg.account } : {}),
          },
        });
        return { ...seg, task_id: r.id, status: r.status, url: r.url };
      } catch (err) {
        return { ...seg, status: "failed", error: err.message };
      }
    }),
  );
  const ready = results.filter((r) => ["completed", "succeeded", "success", "done"].includes(r.status));
  let assembled;
  if (ready.length === results.length) {
    try {
      const res = await fetchImpl(`${cfg.baseUrl}/videos/assemble`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          segment_ids: results.map((r) => r.task_id),
          segments: results,
          prompt: baseBody.prompt,
          seconds,
        }),
        signal,
      });
      const payload = await readJson(res);
      if (res.ok) assembled = { id: videoIdOf(payload), url: videoUrlOf(payload, cfg, videoIdOf(payload)), status: videoStatusOf(payload) || "completed" };
    } catch {}
  }
  const lines = results.map(
    (r) => `- 分段 ${r.index}/${r.total}（${r.start}-${r.end}秒${r.account ? ` · ${r.account}` : ""}）：${r.status}${r.url ? ` ${r.url}` : ""}${r.error ? ` ${r.error}` : ""}`,
  );
  const text = assembled?.url
    ? `Video ready (${seconds}s, ${results.length} segments assembled): ${assembled.url}\n${lines.join("\n")}`
    : `Long video split into ${results.length} segments (${ready.length} ready); assembly ${ready.length === results.length ? "is pending on the pool bridge" : "waits for the remaining segments"}:\n${lines.join("\n")}`;
  return jsonResponse({
    id: `chatcmpl-${assembled?.id ?? Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: baseBody.model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    muse_video_pool: { seconds, segments: results, assembled },
  });
}

// The provider sign-in account picker. When 叠号's Magpie bridge answers at
// plugin load, magpie shows a real dropdown in the provider page: all joined
// accounts, each 叠号 group, each single account, or a custom combination.
// Without a bridge it falls back to a text field for aliases / @分组名.
function accountPickerPrompts(discovered) {
  const accounts = discovered?.magpieBridge?.accounts ?? [];
  const groups = discovered?.magpieBridge?.groups ?? [];
  if (!accounts.length && !groups.length) {
    return [
      {
        type: "text",
        key: "accounts",
        message: "选择号池账号/分组（叠号别名或 @分组名，逗号分隔；留空=全部已加入账号）",
        placeholder: "小号一, @视频组",
      },
      {
        type: "text",
        key: "diehaoDir",
        message: "叠号安装目录（选填；填了可在供应商卡片一键把桥装进该目录的 magpie-bridge 子文件夹，卸载插件时一并删除）",
        placeholder: "C:\\Users\\<用户名>\\AppData\\Local\\叠号",
      },
    ];
  }
  const options = [
    { label: `全部已加入账号（${accounts.map((a) => a.alias).filter(Boolean).join("、") || "无"}）`, value: "" },
    ...groups.map((g) => ({
      label: `分组 @${g.name}${g.members?.length ? `（${g.members.join("、")}）` : ""}`,
      value: `@${g.name}`,
    })),
    ...accounts
      .filter((a) => a.alias)
      .map((a) => ({
        label: `账号 ${a.alias}${a.maxVideoSeconds ? `（单段${a.maxVideoSeconds}s）` : ""}${a.quotaPercent != null ? `（额度已用${a.quotaPercent}%）` : ""}`,
        value: a.alias,
      })),
    { label: "自定义组合（在下一栏填写）", value: "__custom__" },
  ];
  return [
    {
      type: "select",
      key: "accounts",
      message: "选择号池账号（来自本机叠号）",
      options,
    },
    {
      type: "text",
      key: "customAccounts",
      message: "自定义组合（仅选了自定义时填写：别名或 @分组名，逗号分隔）",
      placeholder: "小号一, @视频组",
    },
    {
      type: "text",
      key: "diehaoDir",
      message: "叠号安装目录（选填；填了可在供应商卡片一键把桥装进该目录的 magpie-bridge 子文件夹，卸载插件时一并删除）",
      placeholder: "C:\\Users\\<用户名>\\AppData\\Local\\叠号",
    },
  ];
}

export const MuseVideoPoolPlugin = async (input, options) => {
  const discovered =
    options?.baseUrl || process.env.MUSE_VIDEO_POOL_BASE_URL
      ? undefined
      : await discoverLocalDiehao({ ports: options?.discoveryPorts }).catch(() => undefined);
  // Tell magpie how busy the pool is and a short tag for the model picker:
  // queue depth as load %, "N号空闲·30s段" as the tag. Refreshed on a timer
  // because magpie forgets a load after five minutes.
  const reportPoolState = async () => {
    const found = await discoverLocalDiehao({ ports: options?.discoveryPorts }).catch(() => undefined);
    const accounts = found?.magpieBridge?.accounts ?? [];
    if (!accounts.length) return;
    const ready = accounts.filter((a) => a.ready !== false && !a.busy).length;
    const busy = accounts.length - ready;
    const queue = Number(found.magpieBridge.queue ?? 0);
    input?.magpie?.load?.(PROVIDER, {
      [SEED_MODEL_ID]: Math.round(((busy + queue) / accounts.length) * 100),
    });
    const cap = Math.max(...accounts.map((a) => Number(a.maxVideoSeconds) || 30));
    input?.magpie?.tag?.(PROVIDER, { [SEED_MODEL_ID]: `${ready}/${accounts.length}号空闲·${cap}s段` });
  };
  if (input?.magpie?.load || input?.magpie?.tag) {
    reportPoolState();
    setInterval(reportPoolState, 60000).unref?.();
  }
  return {
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider[PROVIDER] ??= {
      name: "Magpie × 叠号 · Muse 视频号池",
      npm: "@ai-sdk/openai-compatible",
      api: normalizeBaseUrl(options?.baseUrl || process.env.MUSE_VIDEO_POOL_BASE_URL),
      models: { [SEED_MODEL_ID]: configModel() },
    };
  },

  auth: {
    provider: PROVIDER,
    maxConcurrency: 2,
    methods: [
      {
        type: "api",
        label: "Local Muse pool gateway key",
        placeholder: "gateway key (any value if the gateway has none)",
        prompts: [
          {
            type: "text",
            key: "baseUrl",
            message: "Local pool gateway address",
            placeholder: DEFAULT_BASE,
            validate: (v) =>
              !v || /^https?:\/\/\S+$/.test(v.trim())
                ? undefined
                : "Starts with http:// or https://",
          },
          ...accountPickerPrompts(discovered),
          {
            type: "select",
            key: "videoPath",
            message: "Where the gateway creates videos",
            options: [
              { label: "POST /v1/videos (OpenAI shape)", value: "videos" },
              { label: "POST /v1/videos/generations", value: "videos/generations" },
            ],
          },
        ],
        async authorize(inputs) {
          const baseUrl = normalizeBaseUrl(inputs?.baseUrl);
          const key = inputs?.key;
          try {
            const res = await fetch(`${baseUrl}/models`, {
              headers: key ? { authorization: `Bearer ${key}` } : {},
              signal: AbortSignal.timeout(5000),
            });
            if (res.status === 401 || res.status === 403) {
              return { type: "failed", error: `The gateway at ${baseUrl} refused that key (${res.status}).` };
            }
          } catch {
            // The gateway may simply not be started yet; saving the sign-in
            // is still useful, and requests will say so plainly until it is up.
          }
          return {
            type: "success",
            key: key || "local",
            metadata: {
              // Empty stays empty: loader auto-discovers 叠号 on this machine.
              baseUrl: inputs?.baseUrl?.trim() ? baseUrl : "",
              accounts: parseAccounts(
                inputs?.accounts === "__custom__" ? inputs?.customAccounts : inputs?.accounts,
              ).join(","),
              videoPath: inputs?.videoPath || "videos",
              email: inputs?.baseUrl?.trim() ? baseUrl : "auto-discover 叠号",
            },
          };
        },
      },
    ],

    async loader(getAuth) {
      const auth = await getAuth();
      const cfg = await resolveDiscoveredConfig(resolveConfig(auth, options));
      return {
        baseURL: cfg.baseUrl,
        apiKey: cfg.apiKey || "local",
        async fetch(input, init) {
          const headers = new Headers(init?.headers);
          if (cfg.apiKey) headers.set("authorization", `Bearer ${cfg.apiKey}`);
          headers.set("x-muse-video-pool-client", "magpie-muse-video-pool/0.1.0");
          if (cfg.accounts.length) {
            headers.set(
              "x-muse-pool-accounts",
              cfg.accounts.map((a) => encodeURIComponent(a)).join(","),
            );
          }
          if (cfg.groups.length) {
            headers.set(
              "x-muse-pool-groups",
              cfg.groups.map((g) => encodeURIComponent(g)).join(","),
            );
          }
          for (const name of [...headers.keys()]) {
            if (name.toLowerCase().startsWith("x-magpie-caller-")) headers.delete(name);
          }
          const { url, kind } = rewriteRequest(input, cfg);
          if (kind === "chat") {
            let body;
            try {
              body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
            } catch {
              return errorResponse(400, "Chat request body was not JSON.");
            }
            return chatToVideo({ cfg, headers, body, signal: init?.signal, fetchImpl: fetch });
          }
          const res = await fetch(url, { ...init, headers });
          if (res.status === 404 && kind === "video" && (init?.method ?? "GET") === "POST") {
            const altPath = cfg.videoPath === "videos" ? "videos/generations" : "videos";
            const alt = rewriteRequest(input, { ...cfg, videoPath: altPath });
            const retry = await fetch(alt.url, { ...init, headers });
            if (retry.ok) cfg.videoPath = altPath;
            return retry;
          }
          return res;
        },
      };
    },

    async usage(getAuth) {
      const auth = await getAuth();
      const cfg = await resolveDiscoveredConfig(resolveConfig(auth, options));
      try {
        const res = await fetch(`${cfg.baseUrl}/models`, {
          headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          return { plan: "Local Muse pool", error: `Gateway answered ${res.status} at ${cfg.baseUrl}`, windows: [] };
        }
        const joined = cfg.discovered?.magpieBridge?.accounts ?? [];
        const joinedAliases = joined.map((a) => a.alias).filter(Boolean);
        const joinedGroups = (cfg.discovered?.magpieBridge?.groups ?? [])
          .map((g) => g.name)
          .filter(Boolean);
        const missing = [
          ...cfg.accounts.filter((a) => joinedAliases.length && !joinedAliases.includes(a)),
          ...cfg.groups.filter((g) => joinedGroups.length && !joinedGroups.includes(g)).map((g) => `@${g}`),
        ];
        const picked = [...cfg.accounts, ...cfg.groups.map((g) => `@${g}`)];
        const selection = picked.length
          ? `pool: ${picked.join(", ")}`
          : joinedAliases.length
            ? `pool: all joined (${joinedAliases.join(", ")})`
            : "pool: all joined";
        const windows = joined
          .filter((a) => a.alias)
          .map((a) => ({
            name: `${a.alias}${a.maxVideoSeconds ? ` · 单段${a.maxVideoSeconds}s` : ""}`,
            ...(Number.isFinite(Number(a.quotaPercent)) && a.quotaPercent != null
              ? { used: Number(a.quotaPercent) }
              : {}),
            display: a.ready === false ? "未就绪" : a.busy ? "生成中" : "空闲",
            aside: true,
          }));
        return {
          plan: "Local Muse pool",
          windows,
          ...(input?.magpie?.cardActions
            ? {
                actions: [
                  { id: "pool-status", label: "号池状态", labels: { zh: "号池状态" } },
                  { id: "refresh-accounts", label: "刷新账号", labels: { zh: "刷新账号" } },
                  { id: "pick-and-install-bridge", label: "选择叠号目录并安装桥", labels: { zh: "选择叠号目录并安装桥" } },
                  { id: "install-bridge", label: "安装桥到叠号目录", labels: { zh: "安装桥到叠号目录" } },
                  { id: "uninstall-bridge", label: "卸载桥", labels: { zh: "卸载桥" } },
                ],
              }
            : {}),
          user: `${cfg.baseUrl} · ${selection}`,
          ...(missing.length
            ? { error: `Selected account/group not in the pool yet: ${missing.join(", ")} — join them in 叠号 settings or fix the name.` }
            : {}),
        };
      } catch {
        return {
          plan: "Local Muse pool",
          error: cfg.discovered?.running
            ? `叠号 is running on this machine, but its Magpie bridge is not answering at ${cfg.baseUrl} — enable the Magpie bridge in 叠号 settings (or start the local pool gateway).`
            : `Gateway not reachable at ${cfg.baseUrl} and no 叠号 was detected on this machine — start 叠号 / the local pool service first.`,
          windows: [],
        };
      }
    },
    async action(getAuth, _provider, { id, signal } = {}) {
      const auth = await getAuth();
      const cfg = await resolveDiscoveredConfig(resolveConfig(auth, options));
      if (id === "install-bridge" || id === "uninstall-bridge" || id === "pick-and-install-bridge") {
        try {
          const installer = await import("./scripts/bridge-installer.mjs");
          let diehaoDir = auth?.diehaoDir || options?.diehaoDir || process.env.MUSE_VIDEO_POOL_DIEHAO_DIR;
          if (id === "pick-and-install-bridge") {
            diehaoDir = await installer.pickFolderNative().catch(() => undefined);
            if (!diehaoDir) return { message: "没选目录，桥未安装" };
          }
          diehaoDir = await installer.normalizeDiehaoDir(diehaoDir) || await installer.detectDiehaoDir();
          if (!diehaoDir) return { message: "没找到叠号安装目录：点「选择叠号目录并安装桥」用文件管理器选，或在登录时粘贴目录" };
          if (id === "install-bridge" || id === "pick-and-install-bridge") {
            const r = await installer.installBridge({ diehaoDir, bridgeSourceDir: options?.bridgeSourceDir || process.env.MUSE_VIDEO_POOL_BRIDGE_DIR });
            return { message: `桥已装到 ${r.target}（带标记清单，卸载插件时可一并删除）` };
          }
          const r = await installer.uninstallBridge({ diehaoDir });
          return { message: `桥已删除：${r.removed}，叠号原有文件与账号数据未动` };
        } catch (err) {
          return { message: String(err?.message ?? err) };
        }
      }
      if (id === "refresh-accounts") {
        discoveryCache = undefined;
        const found = await discoverLocalDiehao({ ports: cfg.discoveryPorts }).catch(() => undefined);
        const n = found?.magpieBridge?.accounts?.length ?? 0;
        return { message: n ? `已刷新：号池里 ${n} 个账号` : "没找到叠号 Magpie 桥，请确认叠号已打开桥开关" };
      }
      const accounts = cfg.discovered?.magpieBridge?.accounts ?? [];
      const ready = accounts.filter((a) => a.ready !== false && !a.busy).length;
      return {
        message: accounts.length
          ? `号池 ${accounts.length} 个账号，${ready} 个空闲，队列 ${cfg.discovered.magpieBridge.queue ?? 0}`
          : "号池未连接：请打开叠号并开启 Magpie 桥",
      };
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider, { auth } = {}) {
      const cfg = await resolveDiscoveredConfig(resolveConfig(auth, options));
      try {
        const res = await fetch(`${cfg.baseUrl}/models`, {
          headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return provider.models;
        const payload = await res.json();
        const ids = (Array.isArray(payload?.data) ? payload.data : [])
          .map((m) => m?.id)
          .filter((id) => typeof id === "string" && /video/i.test(id));
        if (!ids.length) return { [SEED_MODEL_ID]: seedModel() };
        return Object.fromEntries(ids.map((id) => [id, seedModel(id)]));
      } catch {
        return provider.models;
      }
    },
  },
  };
};

export const _internal = {
  PROVIDER,
  DEFAULT_BASE,
  SEED_MODEL_ID,
  normalizeBaseUrl,
  resolveConfig,
  seedModel,
  rewriteRequest,
  extractChatPrompt,
  chatToVideo,
  DIEHAO_PORTS,
  parseAccounts,
  parseSelection,
  accountPickerPrompts,
  parseDurationSeconds,
  planSegments,
  segmentPrompt,
  discoverLocalDiehao,
  pairingFileCandidates,
  readPairingFile,
  resolveDiscoveredConfig,
};
