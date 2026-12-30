// 把便携桥装进你选定的叠号安装目录下的 magpie-bridge 子文件夹。
// 只新增一个带标记的子文件夹，绝不改叠号原有文件；卸载时按清单只删这个子文件夹。
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const BRIDGE_FOLDER = "magpie-bridge";
export const MANIFEST = ".magpie-bridge-manifest.json";

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

export async function detectDiehaoDir(candidates) {
  const guesses = candidates ?? [
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\叠号` : undefined,
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Programs\\叠号` : undefined,
    "C:\\Program Files\\叠号",
    process.env.HOME ? `${process.env.HOME}/Applications/叠号.app` : undefined,
  ].filter(Boolean);
  for (const dir of guesses) if (await exists(dir)) return dir;
  return undefined;
}

export async function installBridge({ diehaoDir, bridgeSourceDir, version = "0.1.0" }) {
  if (!diehaoDir) throw new Error("请先选择叠号安装目录");
  if (!(await exists(diehaoDir))) throw new Error(`叠号安装目录不存在：${diehaoDir}`);
  const target = join(resolve(diehaoDir), BRIDGE_FOLDER);
  if (await exists(target)) {
    const marked = await exists(join(target, MANIFEST));
    if (!marked) throw new Error(`${target} 已存在且不是本插件装的，为防误删不覆盖，请先手动确认`);
  }
  await mkdir(target, { recursive: true });
  const files = [];
  if (bridgeSourceDir) {
    await cp(bridgeSourceDir, target, { recursive: true });
    files.push("(bridge payload)");
  }
  const manifest = {
    app: "magpie-muse-video-pool", kind: "diehao-bridge", schema: 1, version,
    installedAt: new Date().toISOString(), diehaoDir: resolve(diehaoDir), files,
    note: "本文件夹由 magpie 插件 magpie-muse-video-pool 安装，卸载插件时可整夹删除，不影响叠号原有文件与账号数据。",
  };
  await writeFile(join(target, MANIFEST), JSON.stringify(manifest, null, 2));
  await writeFile(join(target, "README-桥说明.txt"),
    "这是 magpie 视频号池的桥（便携版叠号），由 magpie 插件安装。\n用号池时关掉原版叠号、运行本文件夹里的程序；原版与本版不要同时开。\n卸载：在 magpie 插件里点「卸载桥」，或直接删除整个 magpie-bridge 文件夹，不影响叠号与账号数据。\n");
  return { target, manifest };
}

export async function uninstallBridge({ diehaoDir }) {
  const target = join(resolve(diehaoDir), BRIDGE_FOLDER);
  if (!(await exists(join(target, MANIFEST)))) {
    throw new Error(`${target} 没有本插件的标记清单，为防误删不删除`);
  }
  await rm(target, { recursive: true, force: true });
  return { removed: target };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, diehaoDir, bridgeSourceDir] = process.argv.slice(2);
  const run = cmd === "install" ? installBridge({ diehaoDir, bridgeSourceDir })
    : cmd === "uninstall" ? uninstallBridge({ diehaoDir })
    : Promise.reject(new Error("用法: bridge-installer.mjs install|uninstall <叠号安装目录> [桥文件目录]"));
  run.then((r) => console.log(JSON.stringify(r, null, 2))).catch((e) => { console.error(e.message); process.exit(1); });
}

// 你粘贴的路径各种样子都认：带引号、指向 exe、指向子文件夹、尾巴带斜杠。
export async function normalizeDiehaoDir(input) {
  if (!input) return undefined;
  let p = String(input).trim().replace(/^["']|["']$/g, "");
  p = p.replace(/[\\/]+$/, "");
  if (/\.(exe|app)$/i.test(p)) p = p.replace(/[\\/][^\\/]+$/, "");
  // 若粘的是叠号目录里的子文件夹，向上找含叠号程序的根目录
  const { dirname } = await import("node:path");
  let cur = p;
  for (let i = 0; i < 4; i++) {
    const entries = await import("node:fs/promises").then((m) => m.readdir(cur).catch(() => []));
    if (entries.some((e) => /叠号|accountmanager/i.test(e) && /\.(exe|app)$/i.test(e))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return p;
}

// 调用你的电脑自己的文件管理器选根目录：Windows 文件夹选择框 / macOS Finder / Linux zenity。
export async function pickFolderNative({ platform = process.platform, execFileImpl } = {}) {
  const { execFile } = await import("node:child_process");
  const run = execFileImpl ?? ((cmd, args) => new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 120000 }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()))));
  if (platform === "win32") {
    const script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择叠号安装目录'; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }";
    return (await run("powershell", ["-NoProfile", "-STA", "-Command", script])) || undefined;
  }
  if (platform === "darwin") {
    return (await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "选择叠号安装目录")'])) || undefined;
  }
  return (await run("zenity", ["--file-selection", "--directory", "--title=选择叠号安装目录"])) || undefined;
}

// 一键安装并启动：自动从公开 Release 下载对应系统桥包、解压、启动。
// 主人不用再手动下载、解压、找 exe。已有桥则直接启动，不重复下载。
export const BRIDGE_RELEASE = "v0.2.0";
export const BRIDGE_ASSETS = {
  win32: `https://github.com/aswwabop/multi-agent-account-manager-magpie/releases/download/${BRIDGE_RELEASE}/magpie-bridge-payload-windows.zip`,
  darwin: `https://github.com/aswwabop/multi-agent-account-manager-magpie/releases/download/${BRIDGE_RELEASE}/magpie-bridge-payload-macos.zip`,
};

export function bridgeAssetUrl(platform = process.platform) {
  const url = BRIDGE_ASSETS[platform];
  if (!url) throw new Error(`暂不支持的系统：${platform}，桥包只有 Windows 与 macOS`);
  return url;
}

// 找不到叠号安装目录时装到用户数据目录，同样带标记、可整夹删。
export function defaultBridgeParent({ platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") return env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\magpie-muse-video-pool` : undefined;
  if (platform === "darwin") return env.HOME ? `${env.HOME}/Library/Application Support/magpie-muse-video-pool` : undefined;
  return env.HOME ? `${env.HOME}/.local/share/magpie-muse-video-pool` : undefined;
}

export async function findBridgeExecutable(dir) {
  const { readdir } = await import("node:fs/promises");
  const queue = [dir];
  let fallback;
  while (queue.length) {
    const cur = queue.shift();
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(cur, e.name);
      if (e.isDirectory()) {
        if (/\.app$/i.test(e.name) && /叠号|accountmanager|magpie/i.test(e.name)) return p;
        queue.push(p);
      } else if (/\.exe$/i.test(e.name) && !/sing-box|ffmpeg|uninstall/i.test(e.name)) {
        if (/叠号|accountmanager|magpie/i.test(e.name)) return p;
        fallback ??= p;
      }
    }
  }
  return fallback;
}

async function defaultExec(cmd, args) {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 300000 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
}

export async function extractZip(zipPath, destDir, { platform = process.platform, execImpl } = {}) {
  const run = execImpl ?? defaultExec;
  await mkdir(destDir, { recursive: true });
  if (platform === "win32") {
    await run("powershell", ["-NoProfile", "-Command",
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`]);
  } else if (platform === "darwin") {
    await run("ditto", ["-x", "-k", zipPath, destDir]);
  } else {
    await run("unzip", ["-o", zipPath, "-d", destDir]);
  }
}

export async function launchBridge(executable, { platform = process.platform, spawnImpl } = {}) {
  if (platform === "darwin" && /\.app$/i.test(executable)) {
    const run = spawnImpl ?? defaultExec;
    await run("open", [executable]);
    return { launched: executable };
  }
  const spawn = spawnImpl ?? (await import("node:child_process")).spawn;
  const child = spawn(executable, [], { detached: true, stdio: "ignore", cwd: resolve(executable, "..") });
  child.unref?.();
  return { launched: executable };
}

export async function oneClickInstallAndLaunch({
  diehaoDir, platform = process.platform, fetchImpl, execImpl, spawnImpl, env = process.env,
} = {}) {
  const parent = diehaoDir ? resolve(diehaoDir) : defaultBridgeParent({ platform, env });
  if (!parent) throw new Error("找不到可安装桥的目录");
  const target = join(parent, BRIDGE_FOLDER);
  const existing = await exists(target) ? await findBridgeExecutable(target) : undefined;
  if (existing) {
    await launchBridge(existing, { platform, spawnImpl });
    return { target, executable: existing, downloaded: false,
      message: `桥已启动：${existing}。请先关掉原版叠号再用桥版，两者不要同时开；桥版里设置→MCP 打开 Magpie 桥、勾账号加入号池，再回 magpie 点「刷新账号」。` };
  }
  if (await exists(target) && !(await exists(join(target, MANIFEST)))) {
    throw new Error(`${target} 已存在且不是本插件装的，为防误删不覆盖，请先手动确认`);
  }
  const url = bridgeAssetUrl(platform);
  const doFetch = fetchImpl ?? fetch;
  const res = await doFetch(url);
  if (!res.ok) throw new Error(`下载桥包失败（${res.status}）：${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const { tmpdir } = await import("node:os");
  const zipPath = join(tmpdir(), `magpie-bridge-${BRIDGE_RELEASE}-${platform}.zip`);
  await writeFile(zipPath, bytes);
  await mkdir(target, { recursive: true });
  await extractZip(zipPath, target, { platform, execImpl });
  await rm(zipPath, { force: true }).catch(() => {});
  const executable = await findBridgeExecutable(target);
  if (!executable) throw new Error(`桥包已解压到 ${target}，但没找到桥版程序，请把该文件夹截图发来排查`);
  const manifest = {
    app: "magpie-muse-video-pool", kind: "diehao-bridge", schema: 1, version: BRIDGE_RELEASE,
    installedAt: new Date().toISOString(), diehaoDir: parent, source: url, executable,
    note: "本文件夹由 magpie 插件一键安装，卸载时可整夹删除，不影响叠号原有文件与账号数据。",
  };
  await writeFile(join(target, MANIFEST), JSON.stringify(manifest, null, 2));
  await writeFile(join(target, "README-桥说明.txt"),
    "这是 magpie 视频号池的桥（便携版叠号），由 magpie 插件一键下载安装。\n用号池时关掉原版叠号；原版与本版不要同时开。\n卸载：在 magpie 插件里点「卸载桥」，或直接删除整个 magpie-bridge 文件夹。\n");
  await launchBridge(executable, { platform, spawnImpl });
  return { target, executable, downloaded: true,
    message: `桥已自动下载安装并启动：${target}。请先关掉原版叠号再用桥版，两者不要同时开；桥版里设置→MCP 打开 Magpie 桥、勾账号加入号池，再回 magpie 点「刷新账号」。` };
}
