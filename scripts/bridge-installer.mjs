// 把便携桥装进主人选定的叠号安装目录下的 magpie-bridge 子文件夹。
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

// 主人粘贴的路径各种样子都认：带引号、指向 exe、指向子文件夹、尾巴带斜杠。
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

// 调用主人电脑自己的文件管理器选根目录：Windows 文件夹选择框 / macOS Finder / Linux zenity。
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
