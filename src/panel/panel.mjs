// Control-panel HTTP routes. Mounted on both:
//   - panel-host.mjs (127.0.0.1:47820) — the desktop control plane; stays up
//     when the relay is stopped. This is the ONLY place the panel page is
//     served, and the only place that owns panel-host lifecycle.
//   - relay-host.mjs — data plane. It mounts the same router
//     for its API surface (per-launch relays POST session/report here), but its
//     `/panel` document 302s to 47820: two live copies of the page on two ports
//     would mean lifecycle buttons acting on whichever process happens to serve
//     them, and a relay-restart request handled BY the relay is self-kill.
//
// Authentication: NONE. Loopback binding is the network boundary (non-127
// peers already 403), and every request — read or write — must carry a
// loopback Host header, so a browser DNS-rebinding page that reaches this
// socket by its rebound name cannot read or write the surface. Writes
// (start/stop/restart, settings, autostart, session report) additionally
// require Origin/Referer on the panel or relay port plus header
// X-AnySwitch-Panel: 1, so a random page on this machine cannot POST those
// routes. Credentials are never echoed. The relay Bearer token still guards
// /v1/* and /openai/* and is not pasted into the browser.

import { mkdirSync, readFileSync, statSync, lstatSync, readdirSync, existsSync, chmodSync, unlinkSync, createWriteStream } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadStore, storePaths as defaultStorePaths } from "../store/store-io.mjs";
import { enableAutostart, disableAutostart, isAutostartEnabled } from "../ops/autostart.mjs";
import { createDesktopShortcut } from "../ops/desktop-shortcut.mjs";
import { loadSettings, saveSettings, defaultSettingsPath, createLogLevelGate, UPDATE_CHANNELS, DEFAULT_UPDATE_CHANNEL } from "../relay/relay-settings.mjs";
import { logLevelAllows } from "../shared/logger.mjs";
import { loadOrGenerateToken } from "../launchers/pi-relay-token.mjs";
import { getRelayStatus, startRelay, stopRelay, restartRelay, RELAY_PORT } from "../relay/relay-process-manager.mjs";
import { spawnAgentSync } from "../agents/agent-sync-spawn.mjs";
import { readSyncStatus, writeSyncStatus, syncStatusFromResult } from "../shared/sync-status.mjs";
import { createSkillsService, pickFile, pickFolder } from "../agents/agent-skills.mjs";
import { createDataBundleService } from "../store/data-bundle.mjs";
import { applyBackupRoot, backupRootInfo, deleteBackup, listBackups, readBackupRoot } from "../ops/backup-location.mjs";
import { createPromptsService } from "../agents/agent-prompts.mjs";
import { createPromptsInjector } from "../agents/agent-prompts-inject.mjs";
import { createStoreService } from "../store/store-service.mjs";
import { createUsageJournal, dayKey } from "../shared/usage-journal.mjs";
import { attributeTerminalSessions, filterTerminalRequestRows } from "../terminal/terminal-attribution.mjs";
import { AGENT_TERMINAL_TARGETS, AGENT_RELAY_PORT, buildAgentSessionLaunch } from "../agents/agent-session-env.mjs";
import { createUsageStats, clampStatDays, stripWirePrefix } from "../shared/usage-stats.mjs";
import { spawnPanelHostRestartHelper } from "./panel-host-restart-helper.mjs";
import {
  clientUpdateJournalDir,
  clientUpdateStatus,
  listClientUpdateRuns,
  readClientUpdateRun,
  reapDeadClientUpdateRuns,
  runningClientUpdate,
  spawnClientUpdateWorker,
  writeClientUpdateRun,
} from "../agents/client-update-journal.mjs";
import { APP_REPO_URL, SELF_UPDATE_CLIENT_ID, spawnSelfUpdateWorker, resolveInstallRoot } from "../ops/app-self-update.mjs";
import { readLocalHead as readLocalHeadDefault, readRemoteRefs as readRemoteRefsDefault } from "../ops/app-git-identity.mjs";
import { compareVersions as compareVersionsDefault, parseVersion as parseVersionDefault } from "../ops/version-check.mjs";
import { loadMessages as sessionLoadMessages, deleteSessions as sessionDeleteSessions, buildTurns as sessionBuildTurns, defaultScanner as sessionScanner, readOpencodeBusy, uniqueSessionRows } from "../agents/session-scan.mjs";
import { createSessionScanOffload } from "../agents/session-scan-worker.mjs";
import { TERMINAL_HOST_PORT } from "../terminal/terminal-process-manager.mjs";
import { probeTerminalCommandTree as defaultProbeTerminalCommandTree, SWITCH_GUARD_PROBE_TIMEOUT_MS } from "../terminal/terminal-switch-guard.mjs";
import { createTerminalSwitchLog } from "../terminal/terminal-switch-log.mjs";
import {
  RESUMABLE_AGENTS,
  TERMINAL_CONVERSATION_BINDINGS_FILE,
  bindingFromMeta,
  createBindingStore,
  pickConversationMeta,
  pickRefreshedMeta,
  resumeArgsFor,
  sameCwd,
} from "../terminal/terminal-conversation-bindings.mjs";
import { createRailStore, TERMINAL_RAIL_STORE_FILE } from "../terminal/terminal-rail-store.mjs";
import { qoderCliExecutablePath, qoderEditionForPath } from "../launchers/qoder-merge-config.mjs";
import { resolveQoderCnCliByOfficialOrder, resolveQoderCliExecutable } from "../agents/agent-discovery.mjs";

// 面板自身的安装目录：git 身份查询（HEAD）与自更新登记都锚在这里。放在
// APP_VERSION 之前——panel-environment 的 VM 切片从版本声明起、到面板 HTML
// 路径常量止，只圈版本声明，不圈路径常量。
// APP_DIR 指仓根（源码在 src/panel/，所以向上两级）：git 身份查询、自更新登记、
// 静态资产与 node_modules  vendor 全部锚在这里。
const APP_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const APP_VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const APP_INFO = Object.freeze({
  version: APP_VERSION,
  platform: process.platform,
  nodeVersion: process.version,
  prerelease: APP_VERSION.includes("-"),
});

const REPO_PANEL_HTML = join(APP_DIR, "panel-ui", "panel.html");
const REPO_PANEL_CSS = join(APP_DIR, "panel-ui", "panel.css");
const REPO_PANEL_JS = join(APP_DIR, "panel-ui", "panel.js");
const REPO_PANEL_WALLPAPER_THEME_JS = join(APP_DIR, "panel-ui", "wallpaper-theme.js");
const REPO_PANEL_LOGO = join(APP_DIR, "docs", "assets", "logo.png");
const REPO_XTERM_JS = join(APP_DIR, "node_modules", "@xterm", "xterm", "lib", "xterm.js");
const REPO_XTERM_CSS = join(APP_DIR, "node_modules", "@xterm", "xterm", "css", "xterm.css");
const REPO_XTERM_FIT_JS = join(APP_DIR, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js");
const REPO_XTERM_UNICODE11_JS = join(APP_DIR, "node_modules", "@xterm", "addon-unicode11", "lib", "addon-unicode11.js");
const REPO_XTERM_WEBGL_JS = join(APP_DIR, "node_modules", "@xterm", "addon-webgl", "lib", "addon-webgl.js");
// The one place the panel page lives. relay-host's copy of this router sends
// document requests here instead of serving a second, indistinguishable copy.
const CONTROL_PLANE_PANEL_URL = "http://127.0.0.1:47820/panel";
// Panel self-restart timing: how long after the response has flushed we let the
// socket settle before exiting, and the ceiling for the case where the flush
// never completes because the client already hung up.
const PANEL_HOST_EXIT_GRACE_MS = 150;
const PANEL_HOST_EXIT_BACKSTOP_MS = 1_200;

// 会话列表快照的 TTL（见 createSessionsListSnapshot）。同样是 stale-while-
// revalidate：TTL 内复用上一次全盘扫描结果，过期后先交旧值再后台补一拍。
// 30s 远大于最坏扫描（实测 8s），所以正常使用下不会出现「扫描刚完又该扫了」。
const SESSIONS_LIST_TTL_MS = 30_000;

// 请求日志路由（/panel/api/stats/logs）的枚举与钳制口径：range 档位 → 含当天
// 往前推的天数（all = 90 天 retention 窗口）；status 档位同时是 errKind 枚举
// 子集（ok 单独映射 ok=true）；pageSize 白名单。非法值一律回落默认。
const LOG_RANGES = ["today", "1d", "7d", "14d", "30d", "all", "custom"];
const LOG_MINUTE_MS = 60_000;
const LOG_RANGE_BACK_DAYS = { today: 0, "7d": 6, "14d": 13, "30d": 29, all: 89 };
const LOG_DAY_MS = 24 * 60 * 60 * 1000;
const LOG_STATUSES = ["all", "ok", "http_429", "http_5xx", "http_4xx", "network", "timeout"];
const LOG_PAGE_SIZES = [20, 50, 100];

// All legitimate panel bodies are KB-scale JSON (settings, aliases, store
// writes). Anything past 1MB is a malfunctioning or hostile client, so the
// body reader cuts it off instead of buffering it. Same class shape as the
// BodyTooLargeError in server.mjs / openai-server.mjs,
// defined locally so the panel does not drag in the relay's dep chain.
const MAX_BODY_BYTES = 1024 * 1024;
const IMPORT_UPLOAD_MAX_BYTES = 256 * 1024 * 1024;
const IMPORT_UPLOAD_DIR = join(tmpdir(), "anyswitch-import-uploads");
const IMPORT_UPLOAD_TTL_MS = 60 * 60 * 1000;
const IMPORT_UPLOAD_FILENAME = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-bundle\.zip$/;
const IMPORT_UPLOAD_MAX_BODY_BYTES = IMPORT_UPLOAD_MAX_BYTES + 1024 * 1024;
const IMPORT_UPLOAD_DIR_OPTIONS = { recursive: true, mode: 0o700 };
const importUploads = new Map();
const activeImportUploads = new Set();
const pickedImportPaths = new Map();
const pickedImportSourcePaths = new Set();
const importUploadPathKey = (target) => { const absolute = resolve(String(target)); return process.platform === "win32" ? absolute.toLowerCase() : absolute; };
function cleanupImportUpload(id) { const item = importUploads.get(id); if (!item) return; importUploads.delete(id); if (pickedImportSourcePaths.has(importUploadPathKey(item.path))) return; try { unlinkSync(item.path); } catch {} }
function sweepImportUploads() {
  const now = Date.now();
  for (const [id, item] of importUploads) if (now - item.createdAt > IMPORT_UPLOAD_TTL_MS) cleanupImportUpload(id);
  for (const [target, createdAt] of pickedImportPaths) if (now - createdAt > IMPORT_UPLOAD_TTL_MS) pickedImportPaths.delete(target);
  let entries;
  try {
    if (!lstatSync(IMPORT_UPLOAD_DIR).isDirectory()) return;
    entries = readdirSync(IMPORT_UPLOAD_DIR, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = IMPORT_UPLOAD_FILENAME.exec(entry.name);
    if (!match || activeImportUploads.has(match[1]) || importUploads.has(match[1])) continue;
    const target = join(IMPORT_UPLOAD_DIR, entry.name);
    if (pickedImportSourcePaths.has(importUploadPathKey(target))) continue;
    try {
      const info = lstatSync(target);
      if (info.isFile() && now - info.mtimeMs > IMPORT_UPLOAD_TTL_MS) unlinkSync(target);
    } catch {}
  }
}
let hardenedImportUploadDir = null;
function ensureImportUploadDir() {
  try {
    mkdirSync(IMPORT_UPLOAD_DIR, IMPORT_UPLOAD_DIR_OPTIONS);
    const dir = lstatSync(IMPORT_UPLOAD_DIR, { bigint: true });
    if (!dir.isDirectory()) throw new Error("import upload path is not a directory");
    if (process.platform !== "win32") {
      chmodSync(IMPORT_UPLOAD_DIR, 0o700);
      return;
    }
    if (hardenedImportUploadDir?.dev === dir.dev && hardenedImportUploadDir.ino === dir.ino) return;
    const options = { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
    const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], options).match(/"(S-1-[0-9-]+)"/)?.[1];
    if (!sid) throw new Error("current user SID unavailable");
    // Harden the directory itself. New uploads inherit its ACL. Grant before disabling inheritance.
    execFileSync("icacls.exe", [IMPORT_UPLOAD_DIR, "/reset"], options);
    execFileSync("icacls.exe", [IMPORT_UPLOAD_DIR, "/grant:r", `*${sid}:(OI)(CI)F`], options);
    execFileSync("icacls.exe", [IMPORT_UPLOAD_DIR, "/inheritance:r"], options);
    hardenedImportUploadDir = { dev: dir.dev, ino: dir.ino };
  } catch (error) {
    throw new Error("无法保护临时导入目录", { cause: error });
  }
}
sweepImportUploads();
const importUploadSweepTimer = setInterval(sweepImportUploads, 10 * 60 * 1000);
importUploadSweepTimer.unref?.();
function readMultipartUpload(req, target) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] || "");
    const boundaryMatch = type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    const boundary = boundaryMatch && (boundaryMatch[1] || boundaryMatch[2]).trim();
    if (!/^multipart\/form-data/i.test(type) || !boundary || boundary.length > 200 || !/^[0-9a-z'()+_,.\/:=?-]+$/i.test(boundary)) {
      const error = new Error("需要表单上传内容"); error.statusCode = 400; reject(error); return;
    }
    const marker = Buffer.from("--" + boundary);
    const delimiter = Buffer.concat([Buffer.from("\r\n"), marker]);
    let state = "first-boundary";
    let buffer = Buffer.alloc(0);
    let fileStream = null;
    let createdFile = false;
    let fileBytes = 0;
    let totalBytes = 0;
    let filename = "";
    let settled = false;
    let streamError = null;
    let inFlightConsume = Promise.resolve();
    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.pause();
      const finishFailure = () => {
        if (createdFile && !pickedImportSourcePaths.has(importUploadPathKey(target))) { try { unlinkSync(target); } catch {} }
        reject(error.statusCode ? error : Object.assign(new Error("上传内容读取失败"), { statusCode: 400 }));
      };
      if (fileStream && !fileStream.closed) { fileStream.once("close", finishFailure); fileStream.destroy(); }
      else finishFailure();
    };
    const openFile = () => {
      if (!fileStream) {
        fileStream = createWriteStream(target, { flags: "wx", mode: 0o600 });
        fileStream.once("open", () => { createdFile = true; });
        fileStream.on("error", (error) => { streamError = error; fail(error); });
      }
      return fileStream;
    };
    const writePart = (bytes) => {
      if (!bytes.length) return;
      fileBytes += bytes.length;
      if (fileBytes > IMPORT_UPLOAD_MAX_BYTES) { const error = new Error("上传内容过大或读取失败"); error.statusCode = 413; throw error; }
      const stream = openFile();
      if (!stream.write(bytes)) return new Promise((resolveWrite, rejectWrite) => {
        const cleanup = () => {
          stream.off("drain", onDrain);
          stream.off("error", onError);
          stream.off("close", onClose);
        };
        const onDrain = () => { cleanup(); resolveWrite(); };
        const onError = (error) => { cleanup(); rejectWrite(error); };
        const onClose = () => onError(new Error("upload file stream closed before drain"));
        stream.once("drain", onDrain);
        stream.once("error", onError);
        stream.once("close", onClose);
      });
    };
    const consume = async (chunk, final = false) => {
      if (chunk.length) buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      let again = true;
      while (again) {
        again = false;
        if (state === "first-boundary") {
          const at = buffer.indexOf(marker);
          if (at < 0) { if (buffer.length > marker.length + 2) throw Error(); return; }
          if (at !== 0) throw Error();
          if (buffer.length < marker.length + 2) return;
          if (buffer.subarray(marker.length, marker.length + 2).toString() !== "\r\n") throw Error();
          buffer = buffer.subarray(marker.length + 2); state = "headers"; again = true;
        } else if (state === "headers") {
          const end = buffer.indexOf(Buffer.from("\r\n\r\n"));
          if (end < 0) { if (buffer.length > 16 * 1024) throw Error(); return; }
          const headers = buffer.subarray(0, end).toString("latin1").split("\r\n");
          if (headers.length !== 2) throw Error();
          const disposition = headers[0].match(/^content-disposition:\s*form-data;\s*name="file";\s*filename="([^"]*)"\s*$/i);
          if (!disposition || !/^content-type:\s*[^\r\n]+$/i.test(headers[1])) throw Error();
          filename = disposition[1];
          if (!filename) throw Error();
          if (!/\.zip$/i.test(filename)) { const error = new Error("unsupported file type"); error.statusCode = 400; throw error; }
          openFile();
          buffer = buffer.subarray(end + 4); state = "file"; again = true;
        } else if (state === "file") {
          const at = buffer.indexOf(delimiter);
          if (at < 0) {
            const keep = delimiter.length + 2;
            if (buffer.length > keep) { await writePart(buffer.subarray(0, buffer.length - keep)); buffer = buffer.subarray(buffer.length - keep); }
            return;
          }
          const suffixAt = at + delimiter.length;
          if (buffer.length < suffixAt + 2) {
            if (at) { await writePart(buffer.subarray(0, at)); buffer = buffer.subarray(at); }
            return;
          }
          const suffix = buffer.subarray(suffixAt, suffixAt + 2).toString();
          if (suffix === "\r\n") throw Error();
          if (suffix !== "--") {
            await writePart(buffer.subarray(0, suffixAt + 1));
            buffer = buffer.subarray(suffixAt + 1); again = true;
            continue;
          }
          await writePart(buffer.subarray(0, at));
          buffer = buffer.subarray(suffixAt + 2); state = "end"; again = true;
        } else if (state === "end") {
          if (buffer.length > 2 || (buffer.length > 0 && buffer[0] !== 13) || (buffer.length === 2 && buffer.toString() !== "\r\n")) throw Error();
          if (buffer.length === 2) { buffer = Buffer.alloc(0); state = "done"; }
          else if (final && buffer.length === 0) state = "done";
          return;
        } else if (state === "done") {
          if (buffer.length) throw Error();
          return;
        }
      }
      if (final && state !== "done") throw Error();
    };
    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > IMPORT_UPLOAD_MAX_BODY_BYTES) {
        fail(Object.assign(new Error("上传内容过大或读取失败"), { statusCode: 413 }));
        return;
      }
      req.pause();
      inFlightConsume = consume(chunk);
      inFlightConsume.then(() => { if (!settled) req.resume(); }).catch((error) => fail(error));
    });
    req.on("end", async () => {
      if (settled) return;
      try {
        await inFlightConsume;
        if (settled) return;
        await consume(Buffer.alloc(0), true);
        if (state !== "done" || !fileStream || streamError) throw streamError || Error();
        fileStream.once("close", () => { if (settled) return; settled = true; resolve({ filename, path: target, size: fileBytes }); });
        fileStream.end();
      } catch (error) { fail(error); }
    });
    req.on("error", fail);
    req.on("aborted", () => fail(Object.assign(new Error("上传中断"), { statusCode: 400 })));
  });
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
    this.statusCode = 413;
  }
}

// 「Agent 装在本机」的判定规则（环境检测 clients → 可见 id 集）：
// 任一安装形态（CLI/桌面）status 非 not_found（found 或 error）即算在——检测
// 出错按在（fail-open，宁可多显示也不藏掉真实存在的 Agent）；全部形态都
// not_found 才算不在。清单缺失/为空/null 返回 null = 检测异常形态，调用方
// 一律按「不过滤」处理。前端 panel.js loadInstalledAgentIds 用同一规则手抄
// 一份（前端无模块通道），改判定时两处同步。
export function deriveVisibleEndpointIds(clients) {
  if (!Array.isArray(clients) || !clients.length) return null;
  const visible = new Set();
  for (const client of clients) {
    const installations = Array.isArray(client.installations) ? client.installations : [];
    if (installations.some((item) => item && item.status !== "not_found")) visible.add(client.id);
  }
  return visible;
}

// Prompts tab facade: pairs the prompts data plane (agent-prompts.mjs) with
// the injector (agent-prompts-inject.mjs). Every mutation is followed by a
// full syncAll across all endpoints; per-endpoint failures land in the
// `sync` snapshot served by getState and never fail the mutation itself.
// `homeDir` is injectable so tests can keep all writes inside temp dirs.
// `isEndpointVisible`（panel.mjs 注入，缺省恒 true 供测试）按「装在本机」
// 收口：getState 的端点清单不含未安装的 Agent；syncAll 对未安装的 Agent 按
// 空预设集处理——既有移除语义会把残留的托管块摘掉（文件只剩块时连文件一起
// 删），等于顺带清理「装过又卸载」留下的注入，也不会给新机器造文件。
export function createPromptsPanelService({ base = process.env, homeDir, isEndpointVisible = () => true } = {}) {
  const data = createPromptsService({ base });
  const injector = createPromptsInjector({ ...(homeDir ? { homeDir } : {}) });
  let lastSync = {};
  const mutateAndSync = (result) => {
    lastSync = injector.syncAll((endpointId) =>
      (isEndpointVisible(endpointId) ? data.resolveForEndpoint(endpointId) : []));
    return result;
  };
  return {
    getState() {
      return {
        ...data.getState(),
        endpoints: injector.listEndpoints()
          .filter((ep) => isEndpointVisible(ep.id))
          .map(({ id, label, hotReload, targetRel }) => ({ id, label, hotReload, targetRel })),
        sync: lastSync,
      };
    },
    setMaster: (enabled) => mutateAndSync(data.setMaster(enabled)),
    createPreset: (fields) => mutateAndSync(data.createPreset(fields)),
    updatePreset: (fields) => mutateAndSync(data.updatePreset(fields)),
    deletePreset: (id) => mutateAndSync(data.deletePreset(id)),
    setPresetEnabled: (args) => mutateAndSync(data.setPresetEnabled(args)),
    reorderPresets: (order) => mutateAndSync(data.reorderPresets(order)),
    setOverride: (args) => {
      if (!injector.hasEndpoint(args?.endpointId)) {
        const error = new Error(`未知端点: ${args?.endpointId}`);
        error.statusCode = 400;
        throw error;
      }
      if (!isEndpointVisible(args?.endpointId)) {
        const error = new Error("该 Agent 未安装，无法配置注入");
        error.statusCode = 400;
        throw error;
      }
      return mutateAndSync(data.setOverride(args));
    },
    // 非变更回填：与 mutateAndSync 同一 syncAll 体，但不碰数据面。「注入文件
    // 在写入面代码合入之前出生/被外部删掉」时按当前预设集补写（启动回填与
    // 可见集变更钩子两个非用户主动触发面走这里）。幂等：内容不变不写。
    resync() {
      lastSync = injector.syncAll((endpointId) =>
        (isEndpointVisible(endpointId) ? data.resolveForEndpoint(endpointId) : []));
    },
  };
}

// extraHeaders：需要与直通代理保持同一响应头时用（终端读路由的 cache-control）。
function sendJson(res, status, body, extraHeaders = null) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...(extraHeaders ?? {}),
  });
  res.end(text);
}

// sendJson 的已序列化版：正文在服务侧（扫描 worker 线程）就是现成 JSON 文本，
// 主线程直写、不再 re-stringify——大载荷的序列化已经挪离面板事件循环。
function sendJsonText(res, status, text, extraHeaders = null) {
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...(extraHeaders ?? {}),
  });
  res.end(text);
}

// 会话列表快照：GET /panel/api/sessions/list 是十家存档的全盘扫描（S2 实测
// 2927 条会话 2.7–8.0s / 1.6MB 响应）。修前每个请求都重扫一遍，面板进程的
// 事件循环被整段按住——终端字节流、SSE 握手、1s 轮询一起停摆。
// 现在：{ at, value } 快照 + 短 TTL + 在飞去重 + 过期先返回旧值、后台补一拍。
// TTL 取 30s 的理由：会话栏是粗粒度清单（列表本身不带 buffer，行只用于选一
// 条去读/去删），而最坏扫描实测 8s——TTL 远大于扫描时长，不会背靠背排队重扫；
// 本进程自己的删除会先就地摘掉对应行再置脏（见 dropRows），用户删完立刻看不
// 到那行；别处新建/删除的会话最多晚 TTL 一拍出现，对「进终端页填左栏历史」
// 这条唯一消费路径没有可感知代价。
//
// 用户显式要「现在刷一遍」（会话管理 tab 的刷新按钮）走 refresh()——那是唯一
// 会等真扫描的入口，见列表路由的 ?refresh=1。这是 TTL 的逃生口：没有它，刷新
// 按钮在窗口内就是个假动作（返回旧数据 + toast「已刷新」）。
// 另两条改快照的通路：dropRows（本进程刚删完行，就地摘行＋置脏）与
// mergeEndpoint（会话栏追赶把单端点新鲜扫描并进来，见该方法注释）。这里刻意
// 不提供 invalidate 式的「整份作废」入口：没有真实调用方，留着就是没人用也没
// 人测的半截 API；需要「立刻与盘面对齐」就走 ?refresh=1，需要「摘掉某行」就
// 走 dropRows。
// （session-scan.mjs 的头注释只描述「怎么读盘」，缓存语义全在这里。）
function createSessionsListSnapshot(load, ttlMs) {
  const inFlight = { p: null };
  let snap = null;
  // 删除代际：dropRows 时 +1。refresh 起飞时记下代际，落地时代际已变说明期间
  // 有删除——那份结果可能含刚删的行（删前扫的盘面），整份丢弃，绝不让已删的
  // 行被写回快照。
  let dropSeq = 0;
  // 删除墓碑：dropRows 摘掉的行记 endpoint＋id。全量扫描成功写快照时清空（盘面
  // 已是删后真值）；mergeEndpoint 拿它挡「删除之后追赶扫描又把该行带回来」的复活
  // ——单端点合并没有 dropSeq 那套起扫记代际的护栏，墓碑就是它的删除语义。
  let droppedKeys = new Set();

  function refresh() {
    if (inFlight.p) return inFlight.p;
    const seqAtStart = dropSeq;
    const round = (async () => {
      try {
        const value = await load();
        // 代际不符＝扫描期间删过行：保持当前快照（它已摘掉那些行），只把值交给
        // 调用方。冷缓存时 snap 仍为 null，下一次 get 会重扫。
        if (seqAtStart === dropSeq) {
          snap = { at: Date.now(), value };
          droppedKeys = new Set();
        }
        return value;
      } finally {
        // 微任务延迟一拍再摘，避免「round 已落定但等待者还没读到」时的同步重扫。
        await Promise.resolve();
        inFlight.p = null;
      }
    })();
    inFlight.p = round;
    return round;
  }

  return {
    // 冷缓存（本进程还没扫过）：只能等这一拍——没有旧值可交，列表不能凭空
    // 空着。失败照实抛给路由（500），与修前一致。
    // 有过结果：TTL 内直接复用；过期则交旧值、后台补一拍，请求绝不等刷新。
    async get() {
      if (!snap) return refresh();
      if (Date.now() - snap.at < ttlMs) return snap.value;
      refresh().catch(() => {});
      return snap.value;
    },
    // 只读当前快照、绝不触发扫描：调用方要的是「本进程此刻已经知道什么」。冷缓存
    // （还没扫过）返回 null，由调用方自己决定是等真扫描还是放行——用于「目标会话
    // 是否存在」这类只该在已有盘面时判的旁证（报告的收口，见 /switch 路由）。
    peek() {
      return snap ? snap.value : null;
    },
    // 强制刷新：等真扫描落地再返回新值（在飞的扫描直接搭车，不重复扫）。
    // 只给用户显式动作（刷新按钮）用，轮询路径不许走这里。
    refresh,
    // 本进程刚删掉的行就地摘掉（响应里立刻不再出现），并把快照置为过期：
    // 下一拍请求先拿这份（已摘掉那行）的旧值，同时后台补一扫与盘面对齐。
    // 没有快照时什么都不做——下一拍自然是冷扫。摘行同时记墓碑（见 droppedKeys），
    // 供 mergeEndpoint 挡复活。
    dropRows(predicate) {
      if (!snap || !Array.isArray(snap.value?.sessions)) return;
      dropSeq += 1;
      const kept = [];
      for (const session of snap.value.sessions) {
        if (predicate(session)) droppedKeys.add(`${session?.endpoint}\u0000${session?.id}`);
        else kept.push(session);
      }
      snap = { at: 0, value: { ...snap.value, sessions: kept } };
    },
    // 单端点合并（会话栏追赶，2026-11-12 行消失案形态二）：把该 agent 的最新
    // 单家扫描并进当前快照——替换该端点行集、刷新 at。修前追赶只回单家结果、
    // 绝不碰快照：等待窗里没人碰它，快照内容停在物化前；切出终端视图再切回时
    // 30s TTL 过期、非强制拉取交回旧快照，整表替换把刚出现的真行抹掉。合并后
    // 刷新 at 只代表「被追赶的那家是新鲜的」，别家的行最多停在上一轮全量扫描
    // ——会话栏一次只显示一个 agent、追赶跟着用户实际在用的终端走，别家行晚到
    // 的代价可接受（全量 TTL 兜底仍在）。约束三条：冷缓存（还没全量扫过）不并
    // ——半份快照会当「已扫过」服务下一拍非强制读；空表不并——scanEndpoint 对
    // 读盘失败与真空表一律降级空表，一次扫描抖动不该有抹掉该家全部行的权力；
    // 墓碑行不复活——删除语义见 droppedKeys。合并后沿用全量列表的排序和去重规则。
    // 在飞的全量扫描落地时会整体覆写快照（起扫早于行物化就把合并进来的行抹回
    // 去）——落地后补一次同样的替换，两种先后都收敛。
    mergeEndpoint(endpoint, sessions) {
      if (!snap || !Array.isArray(snap.value?.sessions)) return;
      const fresh = Array.isArray(sessions) ? sessions : [];
      if (!fresh.length) return;
      const apply = () => {
        if (!snap || !Array.isArray(snap.value?.sessions)) return;
        const merged = snap.value.sessions.filter((row) => !row || row.endpoint !== endpoint);
        for (const row of fresh) {
          if (!row || row.endpoint !== endpoint) continue;
          if (droppedKeys.has(`${row.endpoint}\u0000${row.id}`)) continue;
          merged.push(row);
        }
        snap = { at: Date.now(), value: { ...snap.value, sessions: uniqueSessionRows(merged) } };
      };
      apply();
      if (inFlight.p) inFlight.p.then(apply, () => {});
    },
  };
}

function loopbackHttpOrigin(origin) {
  if (!origin || typeof origin !== "string") return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:") return null;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    return url;
  } catch {
    return null;
  }
}

// AUTH-1 · DNS rebinding 读面门：重绑定页以自己的域名打到同一环回套接字，
// Host 头是请求里唯一「浏览器自报它以为在跟谁说话」的输入。只认环回主机名；
// 端口不校验——浏览器 Host 由 URL 生成，重绑定页必须以真实端口寻址，伪造端口
// 对浏览器攻击者不可得，而同一 router 同时挂在 panel 端口、relay 端口与
// 测试/DI 的临时端口上，钉死端口反而要穿线传参。畸形或缺头一律 fail closed。
// （Node 的 URL 对 IPv6 字面量的 .hostname 保留方括号，故集合里的 [::1] 带框。）
export function isTrustedPanelHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || hostHeader === "") return false;
  let url;
  try {
    url = new URL(`http://${hostHeader.toLowerCase()}`);
  } catch {
    return false;
  }
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

export function isTrustedPanelOrigin(origin, hostHeader) {
  const url = loopbackHttpOrigin(origin);
  if (!url) return false;
  const host = typeof hostHeader === "string" ? hostHeader.toLowerCase() : "";
  if (host) {
    const hostUrl = loopbackHttpOrigin(`http://${host}`);
    if (hostUrl && hostUrl.host === url.host) return true;
  }
  return url.port === "47820" || url.port === String(RELAY_PORT);
}

export function isTrustedPanelMutation(req) {
  // Dual-header read: resident processes spawned before the header rename
  // still send x-apicred-panel until the next relay/panel restart.
  const header = req?.headers?.["x-anyswitch-panel"] ?? req?.headers?.["x-apicred-panel"];
  if (header !== "1") return false;
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (origin) return isTrustedPanelOrigin(origin, host);
  const referer = req.headers.referer;
  if (!referer) return false;
  try {
    const url = new URL(referer);
    return isTrustedPanelOrigin(`${url.protocol}//${url.host}`, host);
  } catch {
    return false;
  }
}

// Pull-mode telemetry: fetch the relay's authoritative live agent metrics from
// its internal loopback endpoint (/api/internal/agents). Returns the agents
// array, or null if the relay is down/unreachable so the caller can fall back.
// Loopback-only and Bearer pi-relay-token guarded on the relay side.
//
// 「拉不到」有两种完全不同的含义，只有一种该让面板自己的收集器顶上：
// - relay 没在听（停止、还没起、端口被占）：它确实不经任何流量，0 请求就是事实；
// - relay 活着只是这一拍没答上（1500ms 预算撞上冷探针，实测冷探针一轮
//   0.64–0.87s，承压时更久）：流量全在它那边，自家收集器交出的是一幅结构相同
//   的假帧——端点显示运行中、请求数与四宫格全空。
// 所以超时单独返回 `{ pullTimeout: true }`（不是数组，调用侧据此分路），注入的
// 测试替身照旧返回数组或 null，两条既有分支都不受影响。
async function defaultFetchRelayAgents(root, token) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/internal/agents`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && Array.isArray(data.agents)) return data.agents;
    return null;
  } catch (err) {
    // AbortSignal.timeout 抛的是 TimeoutError：连接已建立、只是没在预算内答完。
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      return { pullTimeout: true };
    }
    // Relay may be stopped, starting, or not yet listening.
    return null;
  }
}

async function defaultFetchRelayStability(root, token) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/internal/model-stability`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && Array.isArray(data.models)) return data;
    return null;
  } catch {
    return null;
  }
}

// Pull the resident relay's route-chain runtime (which chain node each
// endpoint's 自动路由 currently sits on + when it backed off). Returns the
// { endpoints } payload, or null when the relay is unreachable so the caller
// falls back to an empty map — unlike model-stability there is no local
// collector equivalent in the panel process (no chain state ever lives here).
async function defaultFetchRelayChainRuntime(root, token) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/internal/route-chain-runtime`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && typeof data.endpoints === "object" && data.endpoints !== null) return { endpoints: data.endpoints };
    return null;
  } catch {
    return null;
  }
}

// Pull-mode terminal attribution: the relay's live agent client processes,
// each with its ancestor chain (/api/internal/detected-processes), for
// joining terminal-host sessions by shell pid — plus each session-granular
// endpoint's session metas (row-id-shaped ids with cwd/lastActive/originator):
// codex-sess-* and opencode-sess-* are the bridge data for those two endpoints,
// whose instance rows name a conversation rather than a process;
// workbuddy-sess-* is the third (WB 的 runtime 是池化的，同一会话换 pid 不换行）。
// Returns
// { processes, codexSessions, opencodeSessions, workbuddySessions, zcodeSessions }, or null on failure — the
// caller degrades to unannotated sessions rather than erroring the whole
// session list. An old relay without a given field yields an empty list (that
// bridge then simply never binds, same as before).
async function defaultFetchRelayDetectedProcesses(root, token) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/internal/detected-processes`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && Array.isArray(data.processes)) {
      return {
        processes: data.processes,
        codexSessions: Array.isArray(data.codexSessions) ? data.codexSessions : [],
        opencodeSessions: Array.isArray(data.opencodeSessions) ? data.opencodeSessions : [],
        workbuddySessions: Array.isArray(data.workbuddySessions) ? data.workbuddySessions : [],
        // zcode-sess-* 是第四个会话粒度端点（桌面端共享 utility 进程，实例行按会话
        // 一行）。漏了这一项，feeds.zcode 恒空，zcode 终端 instanceId 恒 null。
        zcodeSessions: Array.isArray(data.zcodeSessions) ? data.zcodeSessions : [],
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Direct terminal-host session-list fetch (47823). Injectable so the router
// is unit-testable without a live terminal-host; the real one resolves the
// same pi-relay-token the proxy uses.
async function defaultFetchTerminalSessionsList(root) {
  let token = null;
  try {
    token = loadOrGenerateToken(root);
  } catch {
    return null;
  }
  try {
    const response = await fetch(`http://127.0.0.1:${TERMINAL_HOST_PORT}/terminal/sessions`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && Array.isArray(data.sessions)) return data.sessions;
    return null;
  } catch {
    return null;
  }
}

// One-click CLI Agent launch: the assembled launch + env delta go straight to
// terminal-host as a session-create body. Injectable like the list fetch so
// the router is unit-testable without a live host; the real one authorises with
// the same pi-relay-token the proxy uses. Returns { status, body }, or null
// when the host is unreachable (the caller answers 503).
async function defaultCreateTerminalSession(body, { token } = {}) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${TERMINAL_HOST_PORT}/terminal/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload };
  } catch {
    return null;
  }
}

// 复活一条已退出的会话：先读它的身份（agentId/cwd），再按当前安装与设置重新
// 组装 launch 与 env，最后交给宿主重开。env 从不落盘，所以凭据只能在这里重建；
// 宿主自己重启一个 agent 会话时拿不到这些值，起来的就是 agent 的原生实例。
// 读的是列表路由而不是单条：单条会连回放窗一起送过来（可达数百 KB），复活只
// 需要身份三件套，而列表本来就不带 buffer。
async function defaultFetchTerminalSession(id, { token } = {}) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${TERMINAL_HOST_PORT}/terminal/sessions`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    const list = Array.isArray(payload?.sessions) ? payload.sessions : [];
    return list.find((item) => item && item.id === id) ?? null;
  } catch {
    return null;
  }
}

// 单会话读（宿主 /terminal/sessions/:id）：宿主的响应里带全量回放窗，所以只给
// 面板代理层用——出网前由 stripSessionReplayWindow 剥掉（见 handleTerminalSessionRead）。
// status 原样带回，宿主的 404 不被抹成 200。
async function defaultFetchTerminalSessionRead(id, { token } = {}) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${TERMINAL_HOST_PORT}/terminal/sessions/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload };
  } catch {
    return null;
  }
}

// 回放窗（session.buffer）属于 SSE 流，不属于任何一次读接口的响应：列表路由在
// handleTerminalSessionsList 里剥，单会话读在这里剥。宿主哪天改成不带了也照常
// 走——剥的动作对不带 buffer 的载荷是幂等的。
function stripSessionReplayWindow(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { buffer, ...rest } = payload;
  return rest;
}

async function defaultRestartTerminalSession(id, body, { token } = {}) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${TERMINAL_HOST_PORT}/terminal/sessions/${encodeURIComponent(id)}/restart`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload };
  } catch {
    return null;
  }
}

// Terminal-host lifecycle pull: the relay owns the host child and
// reports its state at /terminal-host/status (same pi-relay-token guard as
// /api/internal/*). Returns the parsed payload, or null when the relay is
// unreachable so callers degrade instead of erroring.
async function defaultFetchTerminalHostStatus(root, token) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/terminal-host/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && typeof data === "object") return data;
    return null;
  } catch {
    // Relay may be stopped, starting, or not yet listening.
    return null;
  }
}

// start/stop against the same relay routes. The stop route waits for the child
// to actually exit (plus the optional session sweep), so the action budget sits
// well above the status pull's. Returns { status, body }, or null when the
// relay is unreachable (the caller answers 503 relay_unavailable).
async function defaultCallTerminalHostAction(action, body, { token } = {}) {
  if (!token) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/terminal-host/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload };
  } catch {
    return null;
  }
}

// The relay answers with the state nested under `host`; the panel-facing
// payload is flat. The state vocabulary itself (running / stopped /
// stopped-manual / crashed) passes through verbatim — the panel page renders
// it directly — and manualStop is derived when the relay only encodes it in
// the state name.
function normalizeTerminalHostStatus(data) {
  const raw = data?.host && typeof data.host === "object" ? data.host : data;
  const state = typeof raw?.state === "string" ? raw.state : "unknown";
  return {
    state,
    pid: typeof raw?.pid === "number" ? raw.pid : null,
    manualStop: raw?.manualStop === true || state === "stopped-manual",
    lastExit: raw?.lastExit && typeof raw.lastExit === "object" ? raw.lastExit : null,
  };
}

// Bridge the relay's logger (a separate process) into this panel
// process's log bus. The 实时输出 window subscribes to the panel-host's own
// logger, so after the panel/relay split relay-side entries (keep-alive
// retries, stream faults) stopped appearing. This opens a long-lived SSE
// subscription to the relay's /api/internal/logs (same pi-relay-token guard
// as the agents pull) and re-publishes each entry through this logger's
// subscriber fan-out. The relay being down is not an error: the bridge
// retries on a timer and the panel keeps showing its own entries.
//
// MUST only be started by the standalone panel-host (47820). The relay-host
// mounts the same router and streams its own logger natively — starting the
// bridge there would subscribe the relay to its own log endpoint and
// amplify every entry into an infinite loop.
//
// 首连与重连不对称（审计 A3）：首连用 ?live=1 不拿历史——面板进程刚起时把中继侧
// 500 条存量倒灌进本进程总线，只会与各自落盘文件里的旧账重复。首连之后的重连
// 改要全量历史，重放行过两道闸。第一道是出世水位线（首连成功那一刻的
// Date.now()）：早于它的行是本面板进程出生前就躺在中继环里的存量，判重簿只认
// 本进程桥接过的行，分不清它们与断线窗口的新行，不滤的话面板「清空」只清自己
// 的环，下一次重连时这批旧账会整批涌回。第二道按 (ts, level, message) 查判重簿
// 滤掉已桥过的行；断窗新行与中继重启窗口的启动段（listening、初始同步、
// terminal host 结果）晚于水位线、不在簿里，照常补回。桥接透传帧内 ts：补回段与
// 断窗行带真实发生时刻进环、SSE 帧与落盘行，跨面板宿主重启后同一条中继行时间
// 戳不漂移，浏览器端 (ts, level, message) 去重键保持稳定。
export function startRelayLogBridge(logger, relayRoot) {
  let stopped = false;
  let controller = null;
  let retryTimer = null;
  let hasConnected = false;
  // 出世水位线：首连成功那一刻才取值，此后的重连不重置（语义见函数头注释）。
  let birthWatermark = Number.POSITIVE_INFINITY;
  // 去重簿覆盖中继侧 500 条环形缓冲的一轮全量重放，留一倍余量；Set 按插入序
  // 迭代，超容淘汰最旧一枚。同键判重 = 同一条日志（时间戳到毫秒＋级别＋全文）。
  const BRIDGED_KEY_CAP = 1000;
  const bridgedKeys = new Set();

  function scheduleRetry() {
    if (stopped) return;
    retryTimer = setTimeout(connect, 5000);
  }

  async function connect() {
    if (stopped) return;
    let token;
    try {
      token = loadOrGenerateToken(relayRoot);
    } catch {
      scheduleRetry();
      return;
    }
    if (!token) {
      scheduleRetry();
      return;
    }
    controller = new AbortController();
    try {
      const response = await fetch(
        hasConnected
          ? `http://127.0.0.1:${RELAY_PORT}/api/internal/logs`
          : `http://127.0.0.1:${RELAY_PORT}/api/internal/logs?live=1`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: controller.signal,
        },
      );
      if (!response.ok || !response.body) {
        scheduleRetry();
        return;
      }
      if (!hasConnected) {
        birthWatermark = Date.now();
        hasConnected = true;
      }
      // Re-publish relay entries through this process's bus: log() writes to
      // this sink AND fans out to the panel's SSE subscribers. The frame's own
      // ts rides along (third argument) so every outlet carries the occurrence
      // time, not the bridging moment.
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            const entry = JSON.parse(line.slice(5).trim());
            if (entry && entry.level && entry.message) {
              // 出世水位线在判重簿之前：早于首连成功一刻的行是本面板进程订阅前
              // 的存量，重放时整批滤掉，不因重连复活。恰等于水位线的行放行——
              // live 送达过的行已在簿里，由簿兜底。
              if (typeof entry.ts === "number" && entry.ts < birthWatermark) continue;
              // 重连重放里已经桥过的条目不再进总线：内容本就收敛，再放行只会让
              // 面板窗口与落盘文件各多一列重复行。
              const key = `${entry.ts}|${entry.level}|${entry.message}`;
              if (bridgedKeys.has(key)) continue;
              bridgedKeys.add(key);
              if (bridgedKeys.size > BRIDGED_KEY_CAP) {
                bridgedKeys.delete(bridgedKeys.keys().next().value);
              }
              // 级别只取字段。中继自 0.6.x 起不再把级别写进消息文本，但升级过程中
              // 面板可能先重启、对面还是旧进程，旧格式的消息自带 "[level] " 前缀；
              // 原样透传会让窗口里出现两个级别标签，所以这里剥掉一个前导级别标记。
              const message = entry.message.replace(/^\[(info|warn|error)\]\s?/, "");
              logger.log(entry.level, message, entry.ts);
            }
          } catch {
            // Malformed frame: skip it, never kill the bridge.
          }
        }
      }
    } catch {
      // Relay stopped mid-stream or fetch failed — fall through to retry.
    }
    scheduleRetry();
  }

  connect();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    controller?.abort();
  };
}

// Bridge the relay's agent-activity stream (/api/internal/agents-activity,
// same pi-relay-token guard as the agents pull) into this panel process. The
// relay pushes absolute activeRequests states for (endpointId, instanceId)
// pairs: a snapshot frame first, then activity frames only on 0↔N transitions,
// with comment-line heartbeats in between. The bridge keeps a latest-state Map
// so the browser-side /panel/api/agents-activity route can send a fresh client
// the cached snapshot the moment it connects, then forwards frames verbatim;
// relay heartbeat comment lines pass straight through to keep the panel→
// browser SSE alive too. The relay being down is not an error: the bridge
// retries with exponential backoff and the cache keeps the last known truth.
//
// Unlike the log bridge, subscribing the relay to its own stream would only be
// wasteful, not self-amplifying (nothing re-enters the source bus) — still,
// the bridge is created lazily on the first browser subscription, and the
// panel page lives on panel-host only, so relay-host never starts one in
// practice.
export function startRelayActivityBridge(relayRoot) {
  let stopped = false;
  let controller = null;
  let retryTimer = null;
  let failures = 0;
  const subscribers = new Set();
  const latest = new Map();

  const keyOf = (endpointId, instanceId) => `${endpointId} ${instanceId ?? ""}`;

  // The session model every browser client aligns to on connect: one
  // snapshot frame built from the latest per-key state.
  function snapshotFrame() {
    return { type: "snapshot", instances: [...latest.values()] };
  }

  function publish(block) {
    for (const subscriber of subscribers) {
      try {
        subscriber(block);
      } catch {
        // A broken subscriber must never kill the bridge.
      }
    }
  }

  function absorbLine(line) {
    if (line.startsWith(":")) {
      publish(`${line}\n\n`);
      return;
    }
    if (!line.startsWith("data:")) return;
    let frame = null;
    try {
      frame = JSON.parse(line.slice(5).trim());
    } catch {
      // Malformed frame: skip it, never kill the bridge.
      return;
    }
    if (frame?.type === "snapshot" && Array.isArray(frame.instances)) {
      latest.clear();
      for (const inst of frame.instances) {
        if (!inst || typeof inst.endpointId !== "string") continue;
        latest.set(keyOf(inst.endpointId, inst.instanceId ?? null), {
          endpointId: inst.endpointId,
          instanceId: inst.instanceId ?? null,
          activeRequests: typeof inst.activeRequests === "number" ? inst.activeRequests : 0,
          at: typeof inst.at === "number" ? inst.at : null,
        });
      }
    } else if (frame?.type === "activity" && typeof frame.endpointId === "string") {
      latest.set(keyOf(frame.endpointId, frame.instanceId ?? null), {
        endpointId: frame.endpointId,
        instanceId: frame.instanceId ?? null,
        activeRequests: typeof frame.activeRequests === "number" ? frame.activeRequests : 0,
        at: typeof frame.at === "number" ? frame.at : null,
      });
    } else {
      return;
    }
    publish(`${line}\n\n`);
  }

  // 指数退避：1s 起翻倍，30s 封顶；一次成功握手即归零。
  function scheduleRetry() {
    if (stopped) return;
    retryTimer = setTimeout(connect, Math.min(30_000, 1_000 * 2 ** failures));
    failures += 1;
  }

  async function connect() {
    if (stopped) return;
    let token;
    try {
      token = loadOrGenerateToken(relayRoot);
    } catch {
      scheduleRetry();
      return;
    }
    if (!token) {
      scheduleRetry();
      return;
    }
    controller = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/internal/agents-activity`, {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        scheduleRetry();
        return;
      }
      failures = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Frames are single JSON lines; blank lines and the blank line that
        // terminates each SSE block are skipped by absorbLine.
        let sep;
        while ((sep = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 1);
          absorbLine(line.replace(/\r$/, ""));
        }
      }
    } catch {
      // Relay stopped mid-stream or fetch failed — fall through to retry.
    }
    scheduleRetry();
  }

  connect();
  return {
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    snapshotFrame,
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      controller?.abort();
    },
  };
}

export function createPanelRouter({
  storePaths,
  logger,
  metricsCollector,
  base = process.env,
  startTime = Date.now(),
  appInfo = APP_INFO,
  // Relay lifecycle is owned by relay-process-manager (a separate process).
  // These default to the real supervisor but are injectable so the
  // router is unit-testable without spawning processes or binding sockets.
  //
  // The agent-config sync spawner gets the same treatment: the reasoning-level
  // setting governs what every endpoint's config is told, so saving it fires a
  // sync. The default spawns a real child process that rewrites the user's own
  // endpoint configs under ~/.zcode, ~/.pi, ~/.codex and friends — a unit test
  // must never do that, so this is injectable like the relay controls.
  spawnAgentSyncFn = spawnAgentSync,
  // 垫片对账（shim-reconcile.mjs）：手动同步完成后对齐终端命令门牌与接线状
  // 态。默认 null——只有真正的面板宿主（startPanelHost）注入真实现；路由器单
  // 测试与 relay-host 副本不注入即不触发，绝不碰真实注册表。
  reconcileShimsFn = null,
  getRelayStatusFn = (root) => getRelayStatus(root),
  startRelayFn = (root) => startRelay(root),
  stopRelayFn = (root) => stopRelay(root),
  restartRelayFn = (root) => restartRelay(root),
  // Which process owns this router copy: "panel-host" = the control plane on
  // 47820 (serves the page, owns panel lifecycle), "relay-host" = the data
  // plane (API surface only; its /panel document redirects).
  hostKind = "panel-host",
  // Panel-host restart: fire the detached one-shot that waits for 47820 to be
  // released and brings the replacement up. Both this and the self-exit are
  // injectable so the router is unit-testable without spawning processes or
  // the test runner killing itself.
  spawnPanelHostRestartFn = spawnPanelHostRestartHelper,
  exitPanelHostFn = (code) => process.exit(code),
  // Pull-mode telemetry: where handleAgents fetches live metrics from. Kept
   // injectable so tests don't need a real relay bound.
   fetchRelayAgents = defaultFetchRelayAgents,
   fetchRelayStability = defaultFetchRelayStability,
   fetchRelayChainRuntime = defaultFetchRelayChainRuntime,
   fetchRelayDetectedProcesses = defaultFetchRelayDetectedProcesses,
   fetchTerminalSessionsList = defaultFetchTerminalSessionsList,
   createTerminalSession = defaultCreateTerminalSession,
   fetchTerminalSessionFn = defaultFetchTerminalSession,
   // 单会话读（裸 id 的 GET，宿主那条会连回放窗一起送）。面板代理会剥掉回放窗，
   // 单测注入 { status, body } 即可断言剥离，不碰真宿主。
   fetchTerminalSessionReadFn = defaultFetchTerminalSessionRead,
   // 直通代理（proxyTerminal）的出站 fetch。默认就是全局 fetch；单测注入一个假宿主，
   // 才能在不碰真 47823 的前提下钉住子路由（stream 等）的直通形态。
   terminalProxyFetchFn = fetch,
   restartTerminalSessionFn = defaultRestartTerminalSession,
   // 内切换内容前的杀前兜底探测（terminal-switch-guard.mjs）：会话 PTY 树里有没有
   // 活着的命令子进程。默认真跑 PowerShell 全表；单测注入桩，不碰真进程枚举。
   probeTerminalCommandTreeFn = defaultProbeTerminalCommandTree,
  // 判「忙」后复探的间隔：agent 启动期的瞬时子进程（环境探测、chcp、一次性包装壳）
  // 与一次探测超时都会让单次判定落到「忙」，隔一拍再探一次即能分清瞬时与真在跑。
  // 复探在子进程里自己睡这一拍（与首探并行发起），不占首探的等待。
  switchGuardRecheckDelayMs = 700,
  // 复探的查询预算：与首探同宽（同一种枚举、同一批负载，两探判定质量必须一致——
  // 修前复探 1200ms 名义、扣掉启动实得 ≈950ms，比首探窄一截，负载下最先倒）。
  // 默认直接取 guard 的常量，防止两处漂移。上界见 handleTerminalSessionSwitch 的注释。
  switchGuardRecheckTimeoutMs = SWITCH_GUARD_PROBE_TIMEOUT_MS,
  // 切会话决策留痕（terminal-switch-log.mjs）：/switch 准入链各出口与前端埋点
  // 上报（POST /panel/api/terminal/switch-log）共用的 JSONL 写者。默认 null＝
  // 首次写入时按 relayRoot 惰性建真写者（<数据根>/logs/terminal-switch.log——
  // relayRoot 在单测里是临时沙箱，落盘不会外溢到真实用户目录）；单测注入捕获
  // 函数即可断言留痕且不落盘。
  terminalSwitchLogFn = null,
   // 终端会话 ↔ agent 对话存档的绑定（terminal-conversation-bindings.mjs）：
   // 复活时按绑定/兜底扫描给 launch 追加 resume 参数。store 为 null 时按
   // relayRoot 惰性建真库；扫描与刷新拍节可注入，单测不碰真存档、不挂真定时器。
   terminalBindingStore = null,
   // 单端点对话存档扫描（绑定捕获 / 复活兜底共用）。`null` = 走扫描承载
   // （session-scan-worker.mjs：worker 线程里跑，面板进程零阻塞）；单测注入
   // 假扫描函数时原地同步跑，不碰真存档、也不起 worker。
   scanAgentConversationsFn = null,
   // opencode busy 旁证读取（switch-guard 杀前用，语义见 readOpencodeBusy 头
   // 注释）。默认真读取——主键单行查询，毫秒级；单测注入假读，不碰真存档。
   opencodeBusyFn = readOpencodeBusy,
   // 扫描承载的 worker 模块（session-scan-worker.mjs）。默认 null＝用模块自带的
   // 那一个（同文件既是主线程壳也是 worker 体）。给单测一个替换口：把「扫描」
   // 换成忙等块，用来钉住「扫描不占面板事件循环」——修前这条会红。
   sessionScanWorkerFile = null,
   // 扫描承载的进程内兜底（worker 不可用那一拍）。默认 null＝真 session-scan
   // 扫描真 home 存档；单测注入自己的假扫描，别让降级路径读真存档。
   sessionScanFallback = null,
   // 扫描承载降级后的冷却窗（毫秒）。默认 null＝模块默认 5 分钟；单测注入 0
   // 验「冷却到点确实重建」，注入大值验「冷却窗内不重建」。
   sessionScanReviveCooldownMs = null,
   // 终端会话栏的视图状态（归档清单 + 已移除分组目录清单）：store 为 null 时
   // 按 relayRoot 惰性建真库，单测注入内存/临时文件库。
   terminalRailStore = null,
   bindingCaptureDebounceMs = 5000,
   // 「判不出」的负结果退避：刚内切/新开的会话要等 agent 自己写出第一条存档，
   // 扫描才会出现可匹配行。修前判不出就按 5s 一拍重扫（S1：这就是「每 5 秒卡
   // 一次」的开关）。判不出一次后按 bindingCaptureMissBackoffMs 起步翻倍，
   // 封顶 bindingCaptureMissMaxMs——仍然会自愈，但不再无限重扫。
   bindingCaptureMissBackoffMs = 10_000,
   bindingCaptureMissMaxMs = 60_000,
   bindingRefreshDelayMs = 10_000,
   bindingRefreshScheduleFn = (fn, ms) => {
     const timer = setTimeout(fn, ms);
     timer.unref?.();
     return timer;
   },
   // Terminal-host lifecycle against the relay (/terminal-host/*): the
   // relay owns the host child, so status/start/stop all live there behind the
   // same pi-relay-token guard as /api/internal/*. Injectable so tests never
   // touch a live relay.
   fetchTerminalHostStatus = defaultFetchTerminalHostStatus,
   callTerminalHostAction = defaultCallTerminalHostAction,
  // Agent-activity push bridge (startRelayActivityBridge): this process's
  // subscription to the relay's agents-activity SSE plus its latest-state
  // cache. Injectable so tests never touch a live relay; `null` lazily builds the
  // real bridge on the first browser subscription, so a panel-host nobody is
  // watching does not hold a relay connection open.
  agentsActivityBridge = null,
  // Skills tab service (agent-skills.mjs). Injectable so the router is
  // unit-testable without real home directories, junctions, or PowerShell.
  // `null` lazily builds the real service on first skills request.
  skillsService = null,
  // 数据搬迁包服务（data-bundle.mjs）。可注入以便单测；`null` 时首次请求
  // 按当前 base 惰性建真服务。两个原生选择框同样可注入，单测不起对话框进程。
  dataBundleService = null,
  pickFolderFn = pickFolder,
  pickFileFn = pickFile,
  // 备份位置「打开文件夹」的 explorer 拉起。可注入以便单测不开真资源管理器窗口；
  // 真实现不带 windowsHide——explorer 新开的文件夹窗口会继承 SW_HIDE 提示，
  // 窗口在隐藏态诞生，用户看到的就是「点了没反应」。
  spawnExplorerFn = spawn,
  // BYOK 渠道导入服务（byok-import.mjs 装配 byok-remove.mjs）。可注入以便单测；
  // `null` 时首次请求按当前 relayRoot 惰性建真服务。真实模块经动态 import 装入
  // （见路由块注释），所以注入假服务的测试永远不会加载真模块。
  byokImportService = null,
  // Prompts tab facade (createPromptsPanelService). Injectable for tests;
  // `null` lazily builds the real facade on the first prompts request.
  promptsService = null,
  // 两个服务的懒建工厂（注入缝）：默认就是真工厂，懒建行为与副作用顺序不变；
  // 单测注入捕获工厂即可钉住「懒建时注入的 isEndpointVisible 来自环境检测」
  // 这条接线——真 skills 服务会扫真实 home 目录，单测不能为验接线起真服务。
  skillsServiceFactory = createSkillsService,
  promptsServiceFactory = createPromptsPanelService,
  // Store tab service (store-service.mjs). Injectable so the router is
  // unit-testable with a mock; `null` lazily builds the real service on the
  // first store request, rooted at the same storePaths the router uses.
  storeService = null,
  // Usage-stats service (usage-stats.mjs) backing GET /panel/api/stats/state.
  // Injectable for tests; `null` lazily builds the real one on first stats
  // request over a journal rooted at <Anyswitch data root>/usage.
  statsService = null,
  // Watchdog probe snapshot TTL (panel.mjs). Injectable so tests can force
  // revalidation; production default is WATCHDOG_SNAPSHOT_TTL_MS.
  // Journal used for claude session-end rows (and shared with the lazily
  // built statsService). Injectable so tests can capture appendSession
  // without touching the real usage dir; `null` lazily creates one.
  usageJournal = null,
  // Sessions tab service (session-scan.mjs): scanAll() /
  // loadMessagesResponse() / deleteSessions() over the nine agents' on-disk
  // session stores. loadMessagesResponse returns the serialized
  // { ok, messages, turns } body string (worker-thread product).
  // Injectable for tests; `null` lazily binds the real module's exports on
  // the first sessions request.
  sessionScanService = null,
  // 会话列表快照的 TTL（见 createSessionsListSnapshot）。注入给单测：0 = 每一拍
  // 都视为过期（验「先返回旧值、后台刷新」），默认 30s。
  sessionsListTtlMs = SESSIONS_LIST_TTL_MS,
  environmentService = null,
  releaseService = null,
  // 客户端更新的脱离进程。注入给测试；`null` 用真实的脱离拉起。
  // 安装不在面板进程里跑：面板退出会把还没脱离的子进程一起带走，全局目录留半截。
  spawnClientUpdateWorkerFn = null,
  clientUpdateJournalDir: clientUpdateDir = null,
  // 自身更新的脱离进程与面板内换装监听器，同一注入纪律：单测不起真进程、不挂
  // 真定时器，监听器的点火由测试手动泵（捕获 scheduleFn 的回调后自行调用）。
  spawnSelfUpdateWorkerFn = null,
  selfUpdateWatchScheduleFn = (fn, ms) => setInterval(fn, ms),
  selfUpdateWatchCancelFn = (timer) => clearInterval(timer),
  // 自动检测并下载更新的调度（首开一拍 + 周期拍），同一注入纪律。默认 null =
  // 不布拍节：createPanelRouter 的默认 hostKind 就是 panel-host，单测里到处建
  // 路由器，真实拍节只能由 panel-host.mjs 显式传入——否则测试进程里 60 秒后
  // 会真的去查更新、真的拉起 worker。
  selfUpdateAutoDownloadScheduleFn = null,
  // git 身份查询（app-git-identity.mjs）：本地 rev-parse / 远端 ls-remote，供
  // app-info 的 commit 携带与「本地安装 vs 官方发布」一致性判定共用。打包安装
  // 没有 .git，本地身份如实为 null，两条消费面各自降级。注入给单测——真 git 在
  // 测试里既慢又不稳定；默认走真模块。
  readLocalHeadFn = readLocalHeadDefault,
  readRemoteRefsFn = readRemoteRefsDefault,
  // 远端身份短缓存 TTL：进页自动检查吃缓存，refresh=1 的强制检查绕过。
  remoteIdentityTtlMs = 60_000,
  // Claude session-end 记账（journalSessionEnd）的时间源：firstSeen 与 endTs
  // 都取这里。默认真实时钟，行为不变；单测注入可控时钟，startTs/durationMs
  // 的跨度断言就不再依赖真实时间推进（消除墙钟 sleep 的不稳定模式）。
  sessionNowFn = Date.now,
  // 统计渠道名映射是路由级快照，不随单次请求重建；时钟与 TTL 可注入。
  statsNowFn = Date.now,
  statsChannelLabelsTtlMs = 15_000,
}) {
  // 渠道显示名按不可变 id 分键，读取时解析为 displayName。快照属于路由器，
  // 不属于某一次请求：TTL 内复用，过期才刷新，读失败沿用旧表。
  let statsChannelLabels = { at: 0, map: new Map() };
  const refreshStatsChannelLabels = async () => {
    const now = statsNowFn();
    if (now - statsChannelLabels.at < statsChannelLabelsTtlMs) return;
    try {
      if (!storeService) {
        storeService = createStoreService({ paths: defaultStorePaths(storePaths?.root) });
      }
      const board = await storeService.getBoardState();
      if (board?.ok === false || board?.storeOk === false) {
        // 第一次读失败没有旧表可保：把 at 留在 0，下一拍仍可恢复。
        if (statsChannelLabels.map.size > 0) statsChannelLabels.at = now;
        return;
      }
      // 先池后渠道、占用键不覆盖 —— 同名共存时池赢。
      const map = { ...board?.providerNames, ...board?.poolNames };
      statsChannelLabels = { at: now, map: new Map(Object.entries(map)) };
    } catch {
      // store 不可读：保留旧映射（首次失败则全部回退裸 id），不阻塞统计。
      // 首次失败没有旧表可保：与显式 storeOk:false 一样留在 at=0，下一次请求
      // 可以立即恢复，而不是把空映射当作有效快照缓存一个 TTL。
      if (statsChannelLabels.map.size > 0) statsChannelLabels.at = now;
    }
  };
  const settingsFile = defaultSettingsPath(base);
  // 实时输出级别过滤的活读闸门：面板一开就是几小时甚至几天，用户在设置页改了级别，
  // 已经建着的日志流必须当场按新级别走，不能等下次重启面板。它只读设置，不写。
  const logLevelGate = createLogLevelGate(settingsFile, base);
  const relayRoot = storePaths?.root ?? defaultStorePaths().root;
  // 扫描承载（session-scan-worker.mjs）：session-scan 的九个 adapter 全是同步 fs，
  // 在哪调用就在哪按住事件循环。这里把「十家全量」与「单端点」两种扫描都送进
  // 独立 worker 线程；worker 不可用时退回本进程（面板仍出列表，只那一拍会卡），
  // 降级路径在承载里按冷却窗收敛并记 warn。
  // fallback 可注入（sessionScanFallback）：单测要钉「降级那一拍会卡住事件循环」
  // 与「降级也不碰真 home 存档」时，注入自己的假扫描，别让测试去读真存档。
  const scanHost = createSessionScanOffload({
    ...(sessionScanWorkerFile ? { workerFile: sessionScanWorkerFile } : {}),
    ...(sessionScanReviveCooldownMs === null ? {} : { reviveCooldownMs: sessionScanReviveCooldownMs }),
    logger,
    fallback: sessionScanFallback ?? {
      scanAll: () => sessionScanner.scanAll(),
      scanAgent: (agentId) => sessionScanner.scanEndpoint(agentId),
      // worker 起不来/超时/崩溃时退回本进程一拍（＝修前行为，与扫描降级同语义）：
      // 同款 loadMessages + buildTurns + JSON.stringify 组合，产物逐字节一致。
      loadMessagesResponse: async (endpoint, file) => {
        const messages = await sessionLoadMessages(endpoint, file);
        return JSON.stringify({ ok: true, messages, turns: sessionBuildTurns(messages) });
      },
    },
  });
  // 绑定捕获/复活兜底共用的单端点对话存档扫描：只扫该 agent 一家，不是 scanAll
  // ——全量要读十家存档，列表轮询路径用不起。边界：名单外与读盘失败一律降级为
  // 空表（纪律在 session-scan 的 scanEndpoint 里），匹配层拿到空表自然判不出，
  // 按「宁可不接」回落，绝不抛给调用方。默认执行位置是上方的 scanHost（worker
  // 线程），面板进程不被这段同步 fs 扫描按住。
  // 注入的假扫描函数（单测）原地同步跑——不碰真存档，也不起 worker；显式指定
  // 了 worker 模块时一律走 worker（离线钉靠这条证明扫描不占事件循环）。
  const scanAgentConversations = scanAgentConversationsFn && !sessionScanWorkerFile
    ? scanAgentConversationsFn
    : (agentId) => scanHost.scanAgent(agentId);
  // 会话列表快照（短 TTL + 在飞去重 + 过期先返回旧值）。首次用到时才建，
  // 装载函数指向最终绑定的 session-scan 服务（注入的或真模块）。
  let sessionListSnapshot = null;
  // 按「谁提供 scanAll」建快照：注入假服务的单测与真模块各走各的，且只建一次
  // （快照一旦建好就一直服务这个 router 的列表路由）。
  function sessionsListSnapshotFor(svc) {
    if (!sessionListSnapshot) {
      sessionListSnapshot = createSessionsListSnapshot(() => svc.scanAll(), sessionsListTtlMs);
    }
    return sessionListSnapshot;
  }
  // 会话扫描服务：注入的用注入的；没注入的懒建默认——列表扫描、单端点扫描与消息
  // 读取都走扫描承载（worker 线程），九个 adapter 的同步 fs 与消息序列化不跑在
  // 面板进程的事件循环上。列表路由与启动预热共用这一定位点。scanAgent 供会话栏
  // 追赶的单端点强制扫描用（与绑定捕获同一条扫描通路，含注入与降级纪律）。
  function ensureSessionScanService() {
    if (!sessionScanService) {
      sessionScanService = {
        scanAll: () => scanHost.scanAll(),
        scanAgent: (agentId) => scanAgentConversations(agentId),
        loadMessagesResponse: (endpoint, file) => scanHost.loadMessagesResponse(endpoint, file),
        deleteSessions: sessionDeleteSessions,
      };
    }
    return sessionScanService;
  }
  // Watchdog drift snapshot (see createWatchdogSnapshot above): GET /api/settings

  // Lookup chain: ANYSWITCH_PANEL_HTML env override → bundled panel-ui/panel.html.
  // A missing file falls through to servePanelFile's readFileSync failure → 404.
  function resolvePanelHtmlPath() {
    if (process.env.ANYSWITCH_PANEL_HTML) return process.env.ANYSWITCH_PANEL_HTML;
    return REPO_PANEL_HTML;
  }

  // The relay token lives under %LOCALAPPDATA%\Anyswitch (= relayRoot). Reading it
  // here (NOT dirname(storePaths.v2Path), which is undefined after path
  // flattening and silently throws TypeError) is the fix for the decoupled panel
  // seeing empty metrics: the token is what authorises /api/internal/agents.
  function relayPullToken() {
    try {
      return loadOrGenerateToken(relayRoot);
    } catch {
      return null;
    }
  }

  function terminalPullToken() {
    try {
      return loadOrGenerateToken(relayRoot);
    } catch {
      return null;
    }
  }

  async function proxyTerminal(req, res, targetPath, method = req.method, body = undefined) {
    const token = terminalPullToken();
    if (!token) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    try {
      const response = await terminalProxyFetchFn(`http://127.0.0.1:${TERMINAL_HOST_PORT}${targetPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const contentType = response.headers.get("content-type") || "application/json";
      res.writeHead(response.status, { "content-type": contentType, "cache-control": "no-cache" });
      if (!response.body) return res.end();
      const reader = response.body.getReader();
      req.on("close", () => reader.cancel().catch(() => {}));
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (!res.write(Buffer.from(part.value))) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
      return res.end();
    } catch (error) {
      if (!res.headersSent) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable", detail: error.message });
      res.end();
    }
  }

  // ---- Terminal session attribution (virtual terminal) ----
  // The session list stopped being a blind passthrough the moment sessions
  // had to carry owner info: the list joins terminal-host snapshots (shell
  // pid) with the relay's detected client processes (ancestor chains) into a
  // per-session `agent` field. Relay outage degrades to plain shell sessions
  // — never to a failed list.
  const PULLED_DETECTED_STALE_MAX_MS = 5000;
  // 谱系盲可疑轮的回退窗口：relay 有应答但 ancestors 全空（探针单次超时落
  // tasklist 兜底轮）时允许回退到的上一份好 feed 的最大年龄。比拉取失败路
  // 径宽——兜底轮之后要等下一整轮探针扫描好谱系才回来。
  const PULLED_DETECTED_SUSPECT_STALE_MAX_MS = 10000;
  let lastPulledDetected = null; // { at, feed } where feed = { processes, codexSessions, opencodeSessions, workbuddySessions }

  // 谱系盲判定：processes 为空数组，或非空但每行 ancestors 都是空数组——
  // tasklist 兜底轮的 feed 形状（谱系表为空但 relay 有应答）。空 ancestors
  // 意味着 shell pid join 断了，可进程面还在：直接当事实会让全部 agent 终端
  // 丢归属一轮（前端侧栏塌缩回弹的「抽搐」源头）。
  function isLineageBlindFeed(feed) {
    const processes = Array.isArray(feed?.processes) ? feed.processes : [];
    if (processes.length === 0) return true;
    return processes.every((row) => !Array.isArray(row?.ancestors) || row.ancestors.length === 0);
  }

  async function pulledDetectedProcesses(token) {
    const pulled = await fetchRelayDetectedProcesses(relayRoot, token);
    if (pulled) {
      if (isLineageBlindFeed(pulled)) {
        // 可疑轮：窗口内有上一份好 feed 就回退那份——只有好轮写缓存，所以
        // 缓存在册的一定是好 feed，可疑轮绝不覆盖它。窗口外或没有缓存才透
        // 传：没有 agent 在跑的机器 relay 本来就答空 processes，现状语义保持。
        if (lastPulledDetected && Date.now() - lastPulledDetected.at <= PULLED_DETECTED_SUSPECT_STALE_MAX_MS) {
          return lastPulledDetected.feed;
        }
        return pulled;
      }
      lastPulledDetected = { at: Date.now(), feed: pulled };
      return pulled;
    }
    if (lastPulledDetected && Date.now() - lastPulledDetected.at <= PULLED_DETECTED_STALE_MAX_MS) {
      return lastPulledDetected.feed;
    }
    // Last resort, mirroring handleAgents' local-collector fallback: this
    // process's own collector scans processes too (it owns no traffic, but
    // the lineage table is traffic-independent), and its per-endpoint session
    // caches can feed the session bridges the same way. A collector without
    // those getters (older shape) degrades to empty lists.
    if (metricsCollector?.getDetectedClientProcesses) {
      try {
        const processes = metricsCollector.getDetectedClientProcesses();
        if (processes === null || processes === undefined) return null;
        const pull = async (name) => {
          if (typeof metricsCollector[name] !== "function") return [];
          try {
            const metas = await metricsCollector[name]();
            return Array.isArray(metas) ? metas : [];
          } catch {
            return [];
          }
        };
        return {
          processes,
          codexSessions: await pull("getCodexSessionsForTerminalJoin"),
          opencodeSessions: await pull("getOpencodeSessionsForTerminalJoin"),
          workbuddySessions: await pull("getWorkbuddySessionsForTerminalJoin"),
          zcodeSessions: await pull("getZcodeSessionsForTerminalJoin"),
        };
      } catch {
        return null;
      }
    }
    return null;
  }

  // Fresh agents for the attribution join: live pull, then the same bounded
  // staleness window handleAgents serves, else null (names and instance
  // binding fall back inside attributeTerminalSessions).
  async function pulledAgentsForJoin(token) {
    const pulled = await fetchRelayAgents(relayRoot, token);
    // 超时标记不是 agents 数组（见 defaultFetchRelayAgents），不能当成一份快照存进缓存。
    if (Array.isArray(pulled)) {
      lastPulledAgents = { at: Date.now(), agents: pulled };
      return pulled;
    }
    if (lastPulledAgents && Date.now() - lastPulledAgents.at <= PULLED_AGENTS_STALE_MAX_MS) {
      return lastPulledAgents.agents;
    }
    return null;
  }

  async function handleTerminalSessionsList(res) {
    // 列表与归属两腿互不依赖、同为网络 I/O：并行发出，墙钟取较慢腿而非两腿
    // 之和（冷轮省下一条串行腿的等待，实测约 1-1.5s）。agents 腿维持条件触
    // 发——detected 为空时拉了也 join 不上，不白花 relay 一轮。
    const [list, feed] = await Promise.all([fetchTerminalSessionsList(relayRoot), pulledDetectedProcesses(terminalPullToken())]);
    if (list === null) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    // Output buffers belong to the SSE stream, not the polling list.
    const sessions = list.map(({ buffer, ...rest }) => rest);
    // 绑定捕获只在控制面进程跑：relay 侧也挂着同一套路由器，绑定库只认
    // panel-host 一个写入方（页面本来就只由 47820 服务，relay 实际收不到
    // 这个轮询，这里把「实际」钉成「制度」）。
    // 捕获是旁路：先让列表响应落地，扫描调度排在当前 turn 之后（见
    // scheduleBindingCapture）。修前这里是同步调用，扫描把这一拍整段按住。
    // 绑定身份随列表下发（boundConversation）：页签＝视口之后，★全新会话★的终端
    // 在宿主记录里永远没有 resume（它不是续接起的），真实对话身份只在绑定库里。
    // 不把它交给前端，左栏那行会话不会亮成 live，点下去会按 resume 再起一条同对话
    // 的进程——同一个对话被两个进程同时写。与 resume 分开命名：resume 是「创建时
    // 要求续接的身份」（去重/换绑读它），boundConversation 是「这条终端现在实际在
    // 跑的对话」（live 匹配读它）。同样只认控制面，同样要求 agentId＋cwd 对得上。
    if (hostKind === "panel-host") {
      const store = terminalBindings();
      for (const session of sessions) {
        if (!session || typeof session.id !== "string") continue;
        const binding = store.get(session.id);
        if (!binding || typeof binding.conversationId !== "string" || !binding.conversationId) continue;
        if (typeof binding.agentId === "string" && binding.agentId !== session.agentId) continue;
        if (typeof binding.cwd === "string" && typeof session.cwd === "string" && !sameCwd(binding.cwd, session.cwd)) continue;
        session.boundConversation = { endpoint: binding.agentId, id: binding.conversationId };
      }
    }
    if (hostKind === "panel-host") scheduleBindingCapture(sessions);
    const detected = feed ? feed.processes : null;
    if (!detected || detected.length === 0) return sendJson(res, 200, { ok: true, sessions });
    const agents = await pulledAgentsForJoin(terminalPullToken());
    const sessionFeeds = {
      codex: feed && Array.isArray(feed.codexSessions) ? feed.codexSessions : [],
      opencode: feed && Array.isArray(feed.opencodeSessions) ? feed.opencodeSessions : [],
      workbuddy: feed && Array.isArray(feed.workbuddySessions) ? feed.workbuddySessions : [],
      zcode: feed && Array.isArray(feed.zcodeSessions) ? feed.zcodeSessions : [],
    };
    sendJson(res, 200, { ok: true, sessions: attributeTerminalSessions(sessions, detected, agents, sessionFeeds) });
  }

  // 单会话读（⊕ 与历史行的共用判定门读它取 id/status）：宿主那条 GET 把全量回放
  // 窗一起送（实测 0.58–0.61MB，ANSI 流 JSON 转义后 ≈5.1×），而调用方只读 id 与
  // status。回放归 SSE 流——与列表路由同一口径，在面板代理层剥掉；宿主侧响应形状
  // 不动（改宿主得换终端宿主进程才生效，会带走当时全部 PTY）。
  // 收益口径：省掉的是**浏览器这一跳的字节与解析**，不是延迟——面板仍要向宿主拉
  // 一次带 buffer 的单读（loopback 0.6MB / 几十毫秒），那一跳的耗时不变。
  // cache-control 与直通代理一致（proxyTerminal 也设 no-cache）。
  async function handleTerminalSessionRead(res, id) {
    const token = terminalPullToken();
    if (!token) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    const read = await fetchTerminalSessionReadFn(id, { token });
    if (!read) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    if (read.status < 200 || read.status >= 300) {
      return sendJson(res, read.status, read.body ?? { ok: false, error: "terminal_host_unavailable" }, { "cache-control": "no-cache" });
    }
    return sendJson(res, 200, stripSessionReplayWindow(read.body), { "cache-control": "no-cache" });
  }

  // ---- 终端会话 ↔ agent 对话存档绑定（复活带回原对话） ----
  // 存储在 relayRoot（%LOCALAPPDATA%\Anyswitch）下，与 terminal-sessions.json
  // 同目录；匹配纪律全在 terminal-conversation-bindings.mjs，这里只做调度。
  function terminalBindings() {
    if (!terminalBindingStore) {
      terminalBindingStore = createBindingStore({ file: join(relayRoot, TERMINAL_CONVERSATION_BINDINGS_FILE) });
    }
    return terminalBindingStore;
  }

  // ---- 终端会话栏视图状态（归档 / 分组移除） ----
  // 与绑定库同一条惰性装配：存储在 relayRoot 下，读写失败不影响面板主流程——
  // 归档与分组移除是视图状态，丢了最坏回到「没归档过」，不该把列表路由带崩。
  function terminalRailPrefs() {
    if (!terminalRailStore) {
      terminalRailStore = createRailStore({ file: join(relayRoot, TERMINAL_RAIL_STORE_FILE) });
    }
    return terminalRailStore;
  }

  // 视图状态全量快照。进终端会话栏时拉一次，之后每个动作的响应里也带最新快照，
  // 前端不必为了刷新状态再补一发 GET。
  function handleTerminalRailPrefs(res) {
    const { archived, removedGroups, groupOrder, pinned } = terminalRailPrefs().list();
    sendJson(res, 200, { ok: true, archived, removedGroups, groupOrder, pinned });
  }

  // 归档动作的入参校验：endpoint 与 id 都必须是实言实的非空串。store 自己也会
  // 清洗，这里提前拒是为了回 400 让前端知道「这条没存上」。
  function railArchiveBody(body) {
    const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!endpoint || !id) return null;
    return { endpoint, id };
  }

  async function handleTerminalRailArchive(req, res, action) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
    }
    try {
      if (action === "archive" || action === "unarchive" || action === "pin" || action === "unpin") {
        const entry = railArchiveBody(body);
        if (!entry) return sendJson(res, 400, { ok: false, error: "会话身份不完整" });
        const store = terminalRailPrefs();
        if (action === "archive") store.archive(entry.endpoint, entry.id);
        else if (action === "unarchive") store.unarchive(entry.endpoint, entry.id);
        else if (action === "pin") store.pin(entry.endpoint, entry.id);
        else store.unpin(entry.endpoint, entry.id);
        const snap = store.list();
        return sendJson(res, 200, { ok: true, archived: snap.archived, pinned: snap.pinned });
      }
      if (action === "group-order") {
        // 全量替换写：前端算出终序（拖拽重排/新组登记）后整表落盘。清单里每项
        // 都得是非空目录串，否则拒——半份顺序落了盘比拒一次请求更难收拾。
        const order = Array.isArray(body?.order)
          ? body.order.filter((item) => typeof item === "string" && item.trim() !== "")
          : [];
        if (order.length === 0) return sendJson(res, 400, { ok: false, error: "目录不能为空" });
        const store = terminalRailPrefs();
        store.setGroupOrder(order);
        const snap = store.list();
        return sendJson(res, 200, { ok: true, groupOrder: snap.groupOrder });
      }
      const dir = typeof body?.dir === "string" ? body.dir.trim() : "";
      if (!dir) return sendJson(res, 400, { ok: false, error: "目录不能为空" });
      const store = terminalRailPrefs();
      if (action === "remove-group") store.removeGroup(dir);
      else store.restoreGroup(dir);
      const snap = store.list();
      return sendJson(res, 200, { ok: true, removedGroups: snap.removedGroups, groupOrder: snap.groupOrder });
    } catch (error) {
      // 落盘失败如实回 500：视图状态没存上，前端要能知道（否则本地显示已归档、
      // 刷新回来还在，比报错更难理解）。
      logger?.error?.(`terminal rail prefs persist failed: ${error?.message}`);
      return sendJson(res, 500, { ok: false, error: "视图状态保存失败，请重试" });
    }
  }

  // 捕获防抖：同一会话两次扫描尝试的最小间隔。记的是「尝试」而非「成功」——
  // 扫描慢/空表同样占一拍，1s 轮询的列表路由才不会每拍都重扫一遍盘。
  const bindingCaptureLastAttempt = new Map(); // sessionId → ms
  // 「判不出」的连续次数：判不出（空表 / 并列 / 目录不重叠）是常态而非异常，
  // 刚内切或新开的会话要等 agent 自己写出第一条存档才会出现匹配行。这里按次数
  // 指数退避（bindingCaptureMissBackoffMs 起步翻倍，封顶 bindingCaptureMissMaxMs），
  // 判出即清——既保证迟早自愈，又不再「每 5s 重扫一遍全盘」。
  const bindingCaptureMissStreak = new Map(); // sessionId → 连续判不出次数
  // 内切保终端 id：捕获扫描必须跟随最新一代身份，旧代返回不得覆盖新代。
  const terminalBindingGenerations = new Map(); // sessionId → 递增代际
  // 同一 agent 的扫描在飞去重：一拍里有多条同 agent 未绑定会话（或内切后连着
  // 几拍）时共用一次扫描，别让 N 条会话排队扫 N 遍盘。
  const agentScanInFlight = new Map(); // agentId → Promise<SessionMeta[]>

  // 单端点扫描的去重壳：同一 agent 已有扫描在飞就搭同一趟车。失败降级为空表
  // （匹配层拿到空表自然判不出，按「宁可不接」回落）。
  function scanAgentConversationsShared(agentId) {
    const running = agentScanInFlight.get(agentId);
    if (running) return running;
    const round = Promise.resolve()
      .then(() => scanAgentConversations(agentId))
      .catch(() => [])
      .finally(() => {
        // 微任务延后一拍再摘：同一 tick 里后到的会话仍能搭上这趟扫描。
        Promise.resolve().then(() => {
          if (agentScanInFlight.get(agentId) === round) agentScanInFlight.delete(agentId);
        });
      });
    agentScanInFlight.set(agentId, round);
    return round;
  }

  // ── qoder 双区域版：会话区域版归属与执行体重定向 ─────────────────────
  // 组装层（M5 合并后）按「CN 在装拉起 CN 入口」裁决 qoder 执行体
  // （agent-discovery resolveQoderLaunchEdition）；而续聊的归属判据是会话/存档
  // 落在哪个数据根，与「哪个在装」正交——双装机器上续 intl 存档仍要换回
  // qodercli。归属判据两侧互补：跑着的会话看 launch 里的执行体路径（entry
  // 调度器、CLI 本体与 PATH 上的 shim 都算），绑定/目标会话看存档文件的根。
  const QODER_INTL_EXE_RE = /[\\/]\.qoder[\\/]bin[\\/]qodercli[\\/]qodercli\.exe$/i;
  const QODER_CN_EXE_RE = /[\\/]\.qoder-cn[\\/]bin[\\/]qoderclicn[\\/]qoderclicn\.exe$/i;
  const QODER_CN_ENTRY_RE = /[\\/]\.qoder-cn[\\/]entry[\\/]qodercn\.cmd$/i;

  // 换靶识别的比对基准（按需缓存一次）：CN 侧取 agent-discovery 剥掉
  // QODER_CN_EXECUTABLE 覆盖分支后的官方序输出（QODERCN_CLI_BIN→PATH 上的
  // qoderclicn→bin 本体）——覆盖值因此认不出→原样保留；intl 侧取
  // resolveQoderCliExecutable 的本体输出（无覆盖分支、直接可用）。PATH 扫描
  // 逐会话逐 token 重复跑会拖列表轮询，缓存一份基准即可；解析抛错（如覆盖
  // 给了相对路径）按认不出处理（null），不让续接路由跟着炸。
  let qoderCnLaunchBaseline;
  let qoderIntlLaunchBaseline;
  function cnLaunchBaseline() {
    if (qoderCnLaunchBaseline === undefined) {
      try { qoderCnLaunchBaseline = resolveQoderCnCliByOfficialOrder(base); }
      catch { qoderCnLaunchBaseline = null; }
    }
    return qoderCnLaunchBaseline;
  }
  function intlLaunchBaseline() {
    if (qoderIntlLaunchBaseline === undefined) {
      qoderIntlLaunchBaseline = resolveQoderCliExecutable(base);
    }
    return qoderIntlLaunchBaseline;
  }

  function qoderTokenEdition(token) {
    if (QODER_CN_EXE_RE.test(token) || QODER_CN_ENTRY_RE.test(token)) return "cn";
    if (QODER_INTL_EXE_RE.test(token)) return "intl";
    const cnBaseline = cnLaunchBaseline();
    if (cnBaseline !== null && token === cnBaseline) return "cn";
    if (token === intlLaunchBaseline()) return "intl";
    return null;
  }

  function qoderSessionEdition(session) {
    const args = session?.launch?.args;
    if (!Array.isArray(args)) return null;
    for (const token of args) {
      if (typeof token !== "string") continue;
      const edition = qoderTokenEdition(token);
      if (edition !== null) return edition;
    }
    return null;
  }

  // 把组装好的 qoder launch 换到目标区域版的 CLI 本体（bin 下的原生执行体，
  // 与 RESUME_COMMAND 的 qodercli/qoderclicn 模板同口径）。目标 CLI 不在盘时
  // 不换：留原解析结果让既有「executable_missing / agent 自身报错」口径兜住，
  // 不拼必死的命令。只替换认得出归属的异根执行体 token（entry 调度器/CLI
  // 本体/PATH 上的 shim，见 qoderTokenEdition 的比对基准）；认不出的（如
  // QODER_*_EXECUTABLE 覆盖值）原样保留——用户显式指定的执行体不被动换。
  function retargetQoderLaunchEdition(launch, edition) {
    if (edition !== "intl" && edition !== "cn") return launch;
    const targetExe = qoderCliExecutablePath(base?.USERPROFILE ?? "", edition);
    if (!existsSync(targetExe)) return launch;
    const args = launch?.launch?.args;
    if (!Array.isArray(args)) return launch;
    let touched = false;
    const nextArgs = args.map((token) => {
      if (typeof token !== "string") return token;
      const tokenEdition = qoderTokenEdition(token);
      if (tokenEdition === null || tokenEdition === edition) return token;
      touched = true;
      return targetExe;
    });
    if (!touched) return launch;
    return { ...launch, launch: { ...launch.launch, args: nextArgs } };
  }

  // 绑定匹配用的会话 edition：只有 qoder 需要这道约束，其余端点恒 null。
  function sessionEditionForBinding(session) {
    return session?.agentId === "qoder" ? qoderSessionEdition(session) : null;
  }

  // 列表路由的异步旁路：给「未绑定且 running 的可续会 agent 会话」补绑定，
  // 顺手清掉会话已消失的孤儿绑定。绝不阻塞、绝不让列表请求失败——全部
  // fire-and-forget，扫描 promise 自己吞错。
  function captureTerminalConversationBindings(sessions) {
    let store;
    let keepIds;
    try {
      store = terminalBindings();
      keepIds = new Set(sessions.map((session) => session?.id).filter(Boolean));
      store.prune(keepIds);
    } catch {
      return; // 绑定库读写失败不影响列表主流程
    }
    // 防抖表同步收：会话消失后它的防抖条目没有存在意义。
    for (const sessionId of [...bindingCaptureLastAttempt.keys()]) {
      if (!keepIds.has(sessionId)) bindingCaptureLastAttempt.delete(sessionId);
    }
    for (const sessionId of [...bindingCaptureMissStreak.keys()]) {
      if (!keepIds.has(sessionId)) bindingCaptureMissStreak.delete(sessionId);
    }
    for (const sessionId of [...terminalBindingGenerations.keys()]) {
      if (!keepIds.has(sessionId)) terminalBindingGenerations.delete(sessionId);
    }
    const now = Date.now();
    for (const session of sessions) {
      if (!session || typeof session.id !== "string" || session.id === "") continue;
      if (session.status !== "running" || !RESUMABLE_AGENTS.has(session.agentId)) continue;
      if (store.get(session.id)) continue;
      // 判不出过一次就按退避窗等：首次仍是 bindingCaptureDebounceMs。
      const misses = bindingCaptureMissStreak.get(session.id) ?? 0;
      const backoff = misses === 0
        ? bindingCaptureDebounceMs
        : Math.min(bindingCaptureMissBackoffMs * 2 ** (misses - 1), bindingCaptureMissMaxMs);
      const lastAttempt = bindingCaptureLastAttempt.get(session.id) ?? 0;
      if (now - lastAttempt < backoff) continue;
      const generation = terminalBindingGenerations.get(session.id) ?? 0;
      const captured = { agentId: session.agentId, cwd: session.cwd, edition: sessionEditionForBinding(session) };
      bindingCaptureLastAttempt.set(session.id, now);
      scanAgentConversationsShared(session.agentId)
        .then((metas) => {
          // 内切保 id，createdAt 不能代表本轮新对话的起点。以最近一次进程
          // 出生为界；扫描返回时身份/目录/代际已变即整份结果作废，防跨代抢绑。
          if ((terminalBindingGenerations.get(session.id) ?? 0) !== generation) return;
          const picked = pickConversationMeta(metas, {
            agentId: captured.agentId,
            cwd: captured.cwd,
            createdAt: session.spawnedAt ?? session.createdAt ?? null,
            lastActiveAt: null,
            edition: captured.edition,
          });
          if (!picked) {
            // 判不出＝负结果入表，下一拍按退避窗等（而不是 5s 后重扫一遍全盘）。
            bindingCaptureMissStreak.set(session.id, misses + 1);
            return;
          }
          bindingCaptureMissStreak.delete(session.id);
          // 扫描期间可能已被兜底路径绑上：已有绑定不覆盖。
          if (!store.get(session.id)) {
            store.set(session.id, bindingFromMeta(picked, { agentId: session.agentId, cwd: session.cwd }, "bound"));
          }
        })
        .catch(() => {});
    }
  }

  // 列表路由的调用口：把整段捕获（含 prune 与扫描调度）挪到当前 turn 之后，
  // 列表响应先落地。修前这里是同步调用，绑定扫描的微任务就排在响应之前——
  // 扫描 2.7–8s，同一时刻到达的 /input 与 SSE 握手全被推迟（S1 实测 4325ms）。
  function scheduleBindingCapture(sessions) {
    setImmediate(() => {
      try {
        captureTerminalConversationBindings(sessions);
      } catch {
        // 捕获是旁路，任何失败都不许冒泡到列表路由之外。
      }
    });
  }

  // 复活要追加的 resume 参数。三级判定：绑定在且存档还在 → 按绑定；绑定没有
  // 或已失效 → 生命周期重叠兜底扫描；还判不出 → null（维持现状空白复活）。
  // 扫描本身失败时：有绑定按绑定用（它先前是对的，扫描失败多半是暂时的），
  // 没绑定就是不接。
  async function resolveBindingForRevive(session) {
    if (!RESUMABLE_AGENTS.has(session.agentId)) return null;
    const store = terminalBindings();
    const identity = { agentId: session.agentId, cwd: session.cwd };
    let metas = null;
    try {
      metas = await scanAgentConversations(session.agentId);
    } catch {
      metas = null;
    }
    const existing = store.get(session.id);
    if (existing) {
      const staleIdentity = existing.agentId !== session.agentId || !sameCwd(existing.cwd, session.cwd);
      if (!staleIdentity) {
        if (metas === null) return { existing, binding: existing };
        const found = metas.find((meta) => meta && meta.id === existing.conversationId);
        if (found) {
          const refreshed = { ...existing, file: typeof found.file === "string" && found.file !== "" ? found.file : existing.file };
          return { existing, binding: refreshed };
        }
        // 绑定的存档已从盘上消失：绑定失效，落兜底。
      }
    }
    if (metas === null) return { existing, binding: null };
    const picked = pickConversationMeta(metas, {
      ...identity,
      createdAt: session.createdAt ?? null,
      lastActiveAt: session.lastActiveAt ?? null,
      edition: sessionEditionForBinding(session),
    });
    return { existing, binding: picked ? bindingFromMeta(picked, identity, "scanned") : null };
  }

  // 复活成功后的自愈换绑：有的 agent resume 会另起新对话存档（绑定里的旧 id
  // 从此不再前进）。延迟一拍重扫，复活时刻之后「唯一活跃」的存档若是新 id
  // 就换绑；零条（还没落笔）或多条（同目录另有对话）都维持原绑定。
  function scheduleBindingRefresh(session, sinceMs) {
    const generation = terminalBindingGenerations.get(session.id) ?? 0;
    bindingRefreshScheduleFn(() => {
      Promise.resolve()
        .then(() => scanAgentConversationsShared(session.agentId))
        .then((metas) => {
          if ((terminalBindingGenerations.get(session.id) ?? 0) !== generation) return;
          const picked = pickRefreshedMeta(metas, { agentId: session.agentId, cwd: session.cwd, sinceMs, edition: sessionEditionForBinding(session) });
          if (!picked) return;
          const store = terminalBindings();
          const current = store.get(session.id);
          if (current?.agentId === session.agentId && sameCwd(current.cwd, session.cwd) && current.conversationId !== picked.id) {
            store.set(session.id, bindingFromMeta(picked, { agentId: session.agentId, cwd: session.cwd }, current.source));
          }
        })
        .catch(() => {});
    }, bindingRefreshDelayMs);
  }

  // 前端切会话埋点的收件口：浏览器写不了文件，前端 terminalSwitchLog 把事件
  // POST 到这里，与 /switch 服务端埋点经同一个写者进同一份 JSONL。事件名限
  // 机读形态（小写/数字/连字符），字段由写者净化——这是留痕管道，不是任意
  // 内容的垃圾筒；鉴权与体型防护走 /panel/api 既有闸（CSRF 头＋readJsonBody）。
  function handleTerminalSwitchLogIngest(res, body) {
    const event = body && typeof body.event === "string" ? body.event : "";
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(event)) return sendJson(res, 400, { ok: false, error: "invalid_event" });
    terminalSwitchLogLazy()(event, body && typeof body.detail === "object" ? body.detail : null);
    return sendJson(res, 200, { ok: true });
  }

  // 内切切换：把一条已开着的终端就地换成目标会话——宿主同记录内
  // terminate 旧进程树→spawn 目标会话→身份换绑，页签不新增。与复活路由的分工：
  // 复活用会话自己的身份重组装；内切用请求体给的目标会话身份（endpoint/id/file）
  // 重组装，cwd 用目标会话的项目目录（claude 这类按项目分存档，目录错了 --resume
  // 找不到会话）。body 不带 resume＝全新内切：把这条终端就地换成一个全新 agent
  // 会话（「新建会话」入口对齐矩阵），身份侧清空旧 resume（clearResume），
  // 绑定重扫不做——没有目标身份可扫，新对话存档由既有绑定捕获路径自然接管。
  // working 判定与在飞闸在面板侧（panel.js terminalRailSwitchOrCreate），本路由
  // 接「已决定内切」的请求，但杀进程前再做一道 switch-guard 复核（见下）：
  // 前端信号覆盖不了静默执行中的命令，不可逆动作的最后一道闸留在服务端。
  async function handleTerminalSessionSwitch(req, res, id, body) {
    // P0 留痕：入口先记一拍（目标会话 id＋resume 目标身份），下方每个出口各记
    // 一拍——修前这条准入链全程零日志，「该内切却新开页签」每次复发都不可归因。
    // 写者自身保证不抛（terminal-switch-log.mjs），埋点不改变任何出口的形状。
    const slog = terminalSwitchLogLazy();
    const resumeReq = body?.resume ?? null;
    slog("recv", {
      id,
      mode: resumeReq !== null ? "resume" : "fresh",
      endpoint: typeof (resumeReq !== null ? resumeReq?.endpoint : body?.agentId) === "string" ? (resumeReq !== null ? resumeReq.endpoint : body.agentId) : "",
      conversation: resumeReq !== null && typeof resumeReq?.id === "string" ? resumeReq.id : null,
    });
    const token = terminalPullToken();
    if (!token) {
      slog("fail", { id, reason: "terminal_host_unavailable", stage: "token" });
      return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    }
    const session = await fetchTerminalSessionFn(id, { token });
    if (!session) {
      slog("fail", { id, reason: "terminal_session_not_found" });
      return sendJson(res, 404, { ok: false, error: "terminal_session_not_found" });
    }
    const resume = body?.resume ?? null;
    // 目标身份：resume 路径＝endpoint＋会话 id（两键缺一即拒）；全新路径＝agentId
    // 必在册。两条都要求 cwd（全新路径用面板「记住上次」，resume 路径用目标会话
    // 项目目录）。错误码全走机器判短码，全新路径不用 resume- 前缀族——前端对那
    // 族落的是续接专用句，全新创建的失败该走通用启动句。
    let endpoint = "";
    let conversationId = "";
    let resumeFile = null;
    if (resume !== null) {
      endpoint = typeof resume?.endpoint === "string" ? resume.endpoint.trim() : "";
      conversationId = typeof resume?.id === "string" ? resume.id.trim() : "";
      if (!endpoint || !conversationId || endpoint.length > 64 || conversationId.length > 256) {
        slog("fail", { id, reason: "resume-invalid", stage: "shape" });
        return sendJson(res, 400, { ok: false, code: "resume-invalid", error: "resume-invalid" });
      }
      if (!Object.prototype.hasOwnProperty.call(AGENT_TERMINAL_TARGETS, endpoint)) {
        slog("fail", { id, reason: "resume-unsupported" });
        return sendJson(res, 400, { ok: false, code: "resume-unsupported", error: "resume-unsupported" });
      }
      if (typeof resume.file === "string" && resume.file.trim()) resumeFile = resume.file.trim();
      // 目标存在性（行为报告的收口）：换绑落点是「整树 terminate + 按目标
      // 身份重组装」。目标会话若在盘上根本不存在，宿主照样换绑，agent 落一行英文
      // 报错——HTTP 200、前端无提示、也不降级新开，用户停在一条不可用的页签上。
      // 这里拿会话列表快照当旁证，三条纪律：
      //  · 冷缓存（本进程还没扫过）不判、放行——首切不该为一次旁证去等全盘扫；
      //  · 快照说没有 → 强制刷一拍再定，仍没有才回 resume-invalid（前端对 resume-*
      //    族落的是已批准的续接失败句，零新增文案）；
      //  · 扫描失败/替身抛错一律放行——把合法切换挡成失败，比多给一次英文报错更糟。
      try {
        const svc = ensureSessionScanService();
        const snapshot = sessionsListSnapshotFor(svc);
        const knownHasTarget = (value) => Array.isArray(value?.sessions) && value.sessions.some(
          (row) => row && row.endpoint === endpoint && String(row.id) === conversationId,
        );
        const warm = snapshot.peek();
        if (warm && !knownHasTarget(warm)) {
          const refreshed = await snapshot.refresh();
          if (refreshed && !knownHasTarget(refreshed)) {
            slog("fail", { id, reason: "resume-invalid", stage: "exists" });
            return sendJson(res, 404, { ok: false, code: "resume-invalid", error: "resume-invalid" });
          }
        }
      } catch {
        /* 判不出目标是否存在：放行，换绑失败面仍由宿主/agent 兜底 */
      }
    } else {
      endpoint = typeof body?.agentId === "string" ? body.agentId.trim() : "";
      if (!endpoint || endpoint.length > 64 || !Object.prototype.hasOwnProperty.call(AGENT_TERMINAL_TARGETS, endpoint)) {
        slog("fail", { id, reason: "agent-invalid" });
        return sendJson(res, 400, { ok: false, code: "agent-invalid", error: "agent-invalid" });
      }
    }
    const cwd = typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : "";
    if (!cwd) {
      slog("fail", { id, reason: resume !== null ? "resume-invalid" : "invalid_cwd", stage: "cwd" });
      return sendJson(res, 400, { ok: false, code: resume !== null ? "resume-invalid" : "invalid_cwd", error: resume !== null ? "resume-invalid" : "invalid_cwd" });
    }
    let claudeBypassPermissions = false;
    try {
      claudeBypassPermissions = loadSettings(settingsFile, base).settings.claudeBypassPermissions === true;
    } catch {
      /* 读取失败不挡切换本身：权限开关按默认（关）组装 */
    }
    let launch;
    try {
      launch = buildAgentSessionLaunch({
        agentId: endpoint,
        cwd,
        port: AGENT_RELAY_PORT,
        token,
        base,
        claudeBypassPermissions,
        ...(resume !== null
          ? {
              resume: {
                endpoint,
                id: conversationId,
                ...(resumeFile ? { file: resumeFile } : {}),
              },
            }
          : {}),
      });
    } catch (error) {
      // 续接相关失败回机器可判的短码（resume-unsupported / resume-invalid，连字符族
      // ——前端 startsWith("resume-") 门据此落已批准续接句，error 字段即码本身、零
      // 文案）；其余组装错误维持原有响应形状。
      const code = error.code === "resume-unsupported" || error.code === "resume-invalid" ? error.code : null;
      slog("fail", { id, reason: code || "launch-error" });
      return sendJson(res, 400, { ok: false, ...(code ? { code } : {}), error: error.message });
    }
    // qoder 双区域版：内切目标的存档根决定执行体区域版（见上面的 retarget
    // 助手）——存档落 CN 根换 qoderclicn，落 intl 根把组装层「CN 在装拉起
    // CN」的答案换回 qodercli。
    if (endpoint === "qoder") {
      launch = retargetQoderLaunchEdition(launch, qoderEditionForPath(resumeFile));
    }
    // 杀前复核（switch-guard）：前端判定门的 working 只覆盖「LLM 请求在途＋输出
    // 活跃窗」，静默执行中的命令（无请求也无输出）两头都够不着，而本路由的落点
    // 是整棵进程树 terminate——不可逆动作前按需探测一次「PTY 树里有没有活着的
    // 命令子进程」。探测失败（null）同样拒：宁多开勿错杀。exited 不探测，树里已
    // 没有活进程，restart 的树杀只剩残留登记的收尾。前端收到 switch_busy 转保活：
    // 旧终端留后台、目标终端挂进当前视口，页签数不变，无需提示。
    if (session.status === "running") {
      // opencode busy 旁证（2026-11-03 现场补的第三道信号）：opencode 的对话跑
      // 在它自家的后台服务进程里，在途请求既不进 relay（在途计数读 0）也不在
      // PTY 树里（树探判干净）——上面两道门对这种形态全盲。绑定的对话若在它
      // 存档里仍处 busy，按 switch_busy 拒换：前端静默转保活，在跑的终端原样
      // 留着。身份取「这条终端现在实际在跑的对话」——绑定优先，无绑定退宿主
      // resume。判不出（null）不挡：本检查只加保护，不新增拒换面。
      if (session.agentId === "opencode") {
        const bound = terminalBindings().get(session.id);
        const busyConversationId = bound && bound.agentId === "opencode" && typeof bound.conversationId === "string" && bound.conversationId !== ""
          ? bound.conversationId
          : (session.resume && session.resume.endpoint === "opencode" && typeof session.resume.id === "string" && session.resume.id !== "" ? session.resume.id : null);
        if (busyConversationId && opencodeBusyFn(busyConversationId) === true) {
          slog("deny", { id, reason: "opencode-busy", conversation: busyConversationId });
          return sendJson(res, 409, { ok: false, code: "switch_busy", error: "switch_busy" });
        }
      }
      // 归属锚：relay 检测面里这个会话的 agent 主进程 pid——有锚时探测从锚起
      //（锚之下的进程才是在跑命令，agent 本体不算），无锚按根形态判（见
      // terminal-switch-guard）。join 复用轮询的拉取缓存，纯内存计算；失败或
      // 无归属都按无锚形态继续判。
      let anchorPid = null;
      try {
        const feed = await pulledDetectedProcesses(token);
        const detected = Array.isArray(feed?.processes) ? feed.processes : null;
        if (detected && detected.length > 0) {
          const agents = await pulledAgentsForJoin(token);
          const [joined] = attributeTerminalSessions([session], detected, agents, {
            codex: Array.isArray(feed.codexSessions) ? feed.codexSessions : [],
            opencode: Array.isArray(feed.opencodeSessions) ? feed.opencodeSessions : [],
            workbuddy: Array.isArray(feed.workbuddySessions) ? feed.workbuddySessions : [],
          });
          const pid = joined && joined.agent && joined.agent.pid;
          if (Number.isInteger(pid) && pid > 0) anchorPid = pid;
        }
      } catch {
        /* 归属失败按无锚形态判 */
      }
      // 双探并行发起：复探子进程先睡 switchGuardRecheckDelayMs 再查，观察点仍
      // 在首探之后一拍，但启动税与首探重叠。修前是串行「首探 + 睡 0.7s + 复探」，
      // 两次 PowerShell 启动税连付。
      //
      // 时限按**负载分布**定，不按空闲机实测（评审阻断项：1500ms 在 12 核跑满的
      // 机器上把空闲会话判成 409，前端静默多开页签）。16 核参考机跑满 0/8/12/16 核
      // 的首探 min/med/max：697/840/1049、1057/1701/2440、1769/2138/3119、
      // 7864/9517/10172（ms）。两探都取 3000ms 查询预算 + 700ms 启动余量 ⇒
      // 12 核跑满那档（端到端最慢 3119ms）落在 3700ms 内，留 ~19% 余量。
      // 16 核全跑满这一档任何 PowerShell 方案都超（纯启动 2.2s、枚举 6–8s）——
      // 那档按 fail-safe 拒换，是已登记的残余风险，不靠抬超时掩盖。
      //
      // 等待上界：启动余量 + max(首探, 间隔 + 复探) = 700 + max(3000, 3700) = 4400ms
      // （修前 4000+700+2000=6700ms）；首探判不出时不等复探，那一路 ≤3700ms。
      //
      // 复探只滤「agent 启动期瞬时子进程」的误判，不动「探测失败亦拒」：真在跑的
      // 命令跨得住两次探测，瞬时子进程跨不住。并行的代价是两次观察的间隔从
      // 「首探耗时 + 700ms」缩到 ≈700ms——间隔变短只会让误判更偏向「拒换」
      // （宁多开勿错杀），不会偏向错杀。
      const recheckAbort = new AbortController();
      // new Promise 的执行器同步跑：复探子进程在首探之前就出发（不是等首探返回
      // 才起第二个进程）。执行器里抛错也走同一条 catch，按 null（拒换）处置。
      const recheckPromise = new Promise((resolve) => resolve(probeTerminalCommandTreeFn(session.pid, {
        anchorPid,
        delayMs: switchGuardRecheckDelayMs,
        timeoutMs: switchGuardRecheckTimeoutMs,
        signal: recheckAbort.signal,
      })))
        // 复探被中止/抛错一律按 null（＝拒换）：中止只发生在首探已判干净的场合，
        // 那个值调用方不再看；异常则沿用「探测失败亦拒」。
        .catch(() => null);
      let first;
      try {
        first = await probeTerminalCommandTreeFn(session.pid, { anchorPid });
      } catch (error) {
        recheckAbort.abort();
        await recheckPromise;
        throw error;
      }
      let recheck = null;
      if (first === true) {
        recheck = await recheckPromise;
      } else {
        // first 为 false（干净）或 null（判不出）：复探都不再采纳，立刻掐掉。
        // null 走 fail-safe 拒换——一次没看完的枚举不能被后来的「干净」观察救回来
        // （评审钉：超时不得当成干净放行），这条只影响安全方向。
        recheckAbort.abort();
        await recheckPromise;
      }
      if (first !== false && recheck !== false) {
        // 留痕带上判据现值：anchor 有无决定探测形态，first/recheck 只可能是
        // true（探到活命令）或 null（判不出，fail-safe 拒换）——false 走不到这里。
        slog("deny", { id, reason: "guard-busy", anchor: anchorPid !== null, first, recheck });
        return sendJson(res, 409, { ok: false, code: "switch_busy", error: "switch_busy" });
      }
    }
    const switchStartedAt = Date.now();
    const restarted = await restartTerminalSessionFn(id, {
      launch: launch.launch,
      cwd: launch.cwd,
      env: launch.env,
      // 身份同步三件＋resume：宿主 restart 路由写进会话记录，去重聚焦、
      // 页签与栏行展示都读它们；env 只走请求体，不经响应回显。全新内切带
      // clearResume 显式清空旧 resume——缺省「不更新」语义会残留旧会话身份。
      ...(resume !== null
        ? { resume: { endpoint, id: conversationId } }
        : { clearResume: true }),
      label: launch.label,
      agentId: launch.agentId,
      agentName: launch.agentName,
    }, { token });
    if (!restarted) {
      slog("fail", { id, reason: "terminal_host_unavailable", stage: "restart" });
      return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    }
    if (restarted.status !== 200) {
      slog("fail", { id, reason: "restart-failed", status: restarted.status });
      return sendJson(res, restarted.status || 500, restarted.body ?? { ok: false });
    }
    const switched = restarted.body;
    const resumeMatches = resume === null ? switched?.resume == null
      : switched?.resume?.endpoint === endpoint && switched.resume.id === conversationId;
    if (switched?.id !== id || switched.status !== "running" || switched.agentId !== launch.agentId
        || !sameCwd(switched.cwd, launch.cwd) || !resumeMatches) {
      slog("fail", { id, reason: "restart-identity-mismatch" });
      return sendJson(res, 409, { ok: false, error: "terminal_session_conflict" });
    }
    // 每次切换都开启新代：在飞的旧代扫描不得把上一段身份绑回来。全新内切
    // 须清旧对话绑定，否则复活会接回旧会话；历史续接把绑定改写到目标身份
    // ——绑定语义是「这条终端现在实际在跑的对话」，切换落地后它就是目标会
    // 话。修前历史续接不换绑：宿主 resume 已指目标、绑定还钉在旧对话上，左
    // 栏 live 行按两套身份各命中一条（双高亮），点旧行走「聚焦已开终端」聚
    // 焦到的却是已换内容的终端，永远回不去（2026-11-03 现场）。agent 若
    // resume 另起新存档，下方 refresh 自愈仍会接上。
    terminalBindingGenerations.set(session.id, (terminalBindingGenerations.get(session.id) ?? 0) + 1);
    if (resume === null) {
      terminalBindings().delete(session.id);
      // 全新内切＝同一终端 id 换了新对话，上一代累计的「判不出」退避必须一起
      // 清掉：否则新对话要等旧代攒到的 40–60s 退避走完才尝试第一次捕获（修前
      // 是 5s）。这正是 S1 的现场——用户点完 ⊕ 想打字，却卡在等绑定上。
      bindingCaptureMissStreak.delete(session.id);
      bindingCaptureLastAttempt.delete(session.id);
    } else {
      // 绑定库是旁路数据面：写失败不挡切换主流程，下一轮捕获/自愈还有机会接上。
      try {
        terminalBindings().set(session.id, {
          agentId: endpoint,
          cwd: launch.cwd,
          conversationId,
          file: resumeFile,
          boundAt: Date.now(),
          source: "switched",
        });
      } catch {
        /* 身份非法或落盘失败：不挡切换 */
      }
    }
    // 换绑自愈：延迟重扫目标目录下「切换时刻之后唯一活跃」的存档——有的 agent
    // resume 会另起新对话存档，届时把绑定改到新 id；判不出维持原绑定。传的是新
    // 身份（endpoint＋目标 cwd），不是宿主记录里的旧归属——空白壳那一栏根本没有
    // 旧身份可言（复活路由传 session 是因它复活的正是会话自己的归属）。全新内切
    // 无目标身份可扫，不走这条——新对话存档由绑定捕获既有路径接管。
    if (resume !== null) scheduleBindingRefresh({ id: session.id, agentId: endpoint, cwd: launch.cwd }, switchStartedAt);
    slog("ok", { id, mode: resume !== null ? "resume" : "fresh", ms: Date.now() - switchStartedAt });
    return sendJson(res, restarted.status || 200, restarted.body ?? {});
  }

  // 一键启动 CLI Agent：本路由只做组装与转发。launch（cmd /c 包装——归属链
  // 的硬前提，见 agent-session-env.mjs）与 env（Anyswitch 凭证，只走环境变
  // 量）在服务端拼好后交给 terminal-host 起 PTY；env 不落盘，也不经响应回
  // 显。写 agent 配置文件、把密钥拼进行面的事一概不做。
  async function handleTerminalAgentSessionCreate(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
    }
    const agentId = typeof body?.agentId === "string" ? body.agentId.trim() : "";
    if (!Object.prototype.hasOwnProperty.call(AGENT_TERMINAL_TARGETS, agentId)) {
      return sendJson(res, 400, { ok: false, error: "请选择一个要启动的 CLI Agent" });
    }
    const token = terminalPullToken();
    if (!token) return sendJson(res, 503, { ok: false, error: "终端服务不在运行，请稍后重试" });
    // bypassPermissions 开关现读现用：保存后下一次一键启动即生效。loadSettings
    // 吞掉解析错误回退默认（关），读取失败不会挡住启动本身。
    let claudeBypassPermissions = false;
    try {
      claudeBypassPermissions = loadSettings(settingsFile, base).settings.claudeBypassPermissions === true;
    } catch {
      claudeBypassPermissions = false;
    }
    let launch;
    try {
      // resume 可选：带它时同一次组装多收一项会话身份（endpoint/id/file），
      // 命令行由服务端按模板重建；不带时走原调用，行为逐位不变。
      launch = body?.resume === undefined || body?.resume === null
        ? buildAgentSessionLaunch({ agentId, cwd: body?.cwd, port: AGENT_RELAY_PORT, token, base, claudeBypassPermissions })
        : buildAgentSessionLaunch({ agentId, cwd: body?.cwd, port: AGENT_RELAY_PORT, token, base, claudeBypassPermissions, resume: body.resume });
    } catch (error) {
      // 续接相关的失败回机器可判的 code（前端据此提示「这个 Agent 不支持续接」
      // 还是「会话信息不全」），其余组装错误维持原有响应形状。
      const code = error.code === "resume-unsupported" || error.code === "resume-invalid" ? error.code : null;
      return sendJson(res, 400, { ok: false, ...(code ? { code } : {}), error: error.message });
    }
    // qoder 双区域版：续接目标的存档根决定执行体区域版（见上面的 retarget
    // 助手）；普通启动与判不出归属的续接维持组装层原解析。
    if (agentId === "qoder") {
      launch = retargetQoderLaunchEdition(launch, qoderEditionForPath(
        typeof body?.resume?.file === "string" ? body.resume.file : null));
    }
    let created = null;
    try {
      created = await createTerminalSession({
        label: launch.label,
        cwd: launch.cwd,
        shell: "cmd",
        cols: Math.max(2, Math.min(240, Number(body?.cols) || 120)),
        rows: Math.max(1, Math.min(120, Number(body?.rows) || 34)),
        launch: launch.launch,
        env: launch.env,
        agentId: launch.agentId,
        agentName: launch.agentName,
        // 续接身份随创建一并记进宿主会话记录（去重聚焦的数据源）：只递
        // endpoint + 会话 id 两个非密字段。能走到这儿 resume 已过
        // buildAgentResumeArgs 校验（端点匹配、id/file 形状合法），宿主还会按
        // 自己的形状再验一遍；file 不递——去重不需要路径。
        ...(body?.resume && typeof body.resume === "object"
          && typeof body.resume.endpoint === "string" && typeof body.resume.id === "string"
          ? { resume: { endpoint: body.resume.endpoint, id: body.resume.id } }
          : {}),
      }, { token });
    } catch {
      created = null;
    }
    if (!created) return sendJson(res, 503, { ok: false, error: "终端服务不在运行，请稍后重试" });
    return sendJson(res, created.status || 201, created.body ?? {});
  }

  // 复活一条已退出的终端会话。与创建路由的分工：创建要 agentId 与工作目录，
  // 复活只用会话自己的身份（agentId + cwd）重新组装启动参数——凭据从不落盘，
  // 这是唯一能让它重新拿到 relay 地址与 token 的通路。纯外壳会话没有可重建的
  // 东西，直接转发重开。
  async function handleTerminalSessionRevive(req, res, id) {
    const token = terminalPullToken();
    if (!token) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    const session = await fetchTerminalSessionFn(id, { token });
    if (!session) return sendJson(res, 404, { ok: false, error: "terminal_session_not_found" });
    let body = {};
    let resumeArgs = null;
    let bindingPlan = null;
    if (session.agentId) {
      if (!Object.prototype.hasOwnProperty.call(AGENT_TERMINAL_TARGETS, session.agentId)) {
        return sendJson(res, 400, { ok: false, error: "unknown_agent" });
      }
      let claudeBypassPermissions = false;
      try {
        claudeBypassPermissions = loadSettings(settingsFile, base).settings.claudeBypassPermissions === true;
      } catch {
        claudeBypassPermissions = false;
      }
      let launch;
      try {
        launch = buildAgentSessionLaunch({
          agentId: session.agentId,
          cwd: session.cwd,
          port: AGENT_RELAY_PORT,
          token,
          base,
          claudeBypassPermissions,
        });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
      // launch 与 cwd 一并带上：可执行文件升级、权限开关变更、工作目录漂移
      // 都在重开时追平。env 只走请求体，不经响应回显。
      // resume 接线：绑定/兜底扫描判得出原对话就追加续会参数，判不出维持
      // 空白复活——接线失败绝不挡复活本身（catch 回落 null）。只在控制面
      // 进程接（绑定库单写入方，同列表捕获的门）。
      bindingPlan = hostKind === "panel-host" ? await resolveBindingForRevive(session).catch(() => null) : null;
      // 已确认要续接的对话同时写回宿主身份：进程生日随复活前移后，
      // 兜底行若只看无 resume 会把旧对话误显示成「新会话」。
      const binding = bindingPlan?.binding;
      resumeArgs = resumeArgsFor(session.agentId, binding);
      // qoder 双区域版：续接目标落在哪个根（或这条会话本是哪个区域版 CLI 起
      // 的）决定重组装的 launch 用哪个执行体——拿 qodercli 续 qoderclicn 根下
      // 的存档只会续空，反之亦然；判不出归属则维持组装层解析的原样。
      if (session.agentId === "qoder") {
        const edition = (binding && qoderEditionForPath(binding.file)) || qoderSessionEdition(session);
        launch = retargetQoderLaunchEdition(launch, edition);
      }
      const resumeIdentity = resumeArgs && binding.agentId === session.agentId && sameCwd(binding.cwd, session.cwd)
        ? { endpoint: session.agentId, id: binding.conversationId } : null;
      body = {
        launch: resumeArgs ? { ...launch.launch, args: [...launch.launch.args, ...resumeArgs] } : launch.launch,
        cwd: launch.cwd,
        env: launch.env,
        ...(resumeIdentity ? { resume: resumeIdentity } : { clearResume: true }),
      };
    }
    const reviveStartedAt = Date.now();
    const restarted = await restartTerminalSessionFn(id, body, { token });
    if (!restarted) return sendJson(res, 503, { ok: false, error: "terminal_host_unavailable" });
    if (restarted.status !== 200) return sendJson(res, restarted.status || 500, restarted.body ?? { ok: false });
    const revived = restarted.body;
    const resumeMatches = body.resume ? revived?.resume?.endpoint === body.resume.endpoint && revived.resume.id === body.resume.id
      : !body.clearResume || revived?.resume == null;
    if (revived?.id !== id || revived.status !== "running" || (body.cwd && !sameCwd(revived.cwd, body.cwd))
        || (session.agentId && revived.agentId !== session.agentId) || !resumeMatches) {
      return sendJson(res, 409, { ok: false, error: "terminal_session_conflict" });
    }
    terminalBindingGenerations.set(session.id, (terminalBindingGenerations.get(session.id) ?? 0) + 1);
    if (bindingPlan) {
      try {
        const store = terminalBindings();
        // A concurrent capture may have supplied a newer binding while the host restarted.
        if (store.get(session.id) === bindingPlan.existing) {
          if (body.resume && bindingPlan.binding !== bindingPlan.existing) store.set(session.id, bindingPlan.binding);
          else if (!body.resume && bindingPlan.existing) store.delete(session.id);
        }
      } catch {
        /* A binding write failure does not undo a successful restart. */
      }
    }
    // 有的 agent resume 会另起新对话存档：复活落稳后延迟重扫，唯一活跃的新
    // 存档换绑进绑定库；判不出就维持原绑定。
    if (body.resume) scheduleBindingRefresh(revived, reviveStartedAt);
    return sendJson(res, restarted.status || 200, restarted.body ?? {});
  }

  // Recent requests for one attributed terminal instance, read off today's
  // usage journal (the only durable per-request ledger). filterTerminalRequest-
  // Rows returns the matching tail newest-first; display shaping stays with
  // the frontend.
  function handleTerminalRequests(url, res) {
    const agentId = url.searchParams.get("agentId") || "";
    const instanceId = url.searchParams.get("instanceId") || "";
    // 折叠行（claude 会话行）的成员键集合：journal 账目逐进程，折叠行的请求
    // 散在全部成员键下；前端从行上的 memberPids 派生这串列表。
    const instanceIds = (url.searchParams.get("instanceIds") || "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    let rows = [];
    try {
      const today = dayKey(Date.now());
      rows = usageJournalLazy().readRequests({ fromDay: today, toDay: today });
    } catch (err) {
      logger?.warn?.(`terminal requests journal read failed: ${err.message}`);
      rows = [];
    }
    sendJson(res, 200, { ok: true, requests: filterTerminalRequestRows(rows, { agentId, instanceId, instanceIds }) });
  }

  // ---- Terminal host lifecycle (relay-owned child, panel drives it) ----
  // /api/status 每秒一拍，host 状态随帧下发；若每拍都直取 relay 等于给它多开
  // 一条轮询，所以轮询侧走短 TTL 缓存。终端页进页要拿现值判态（等不起上一帧），
  // 专用端点永远直取并顺手刷新缓存；start/stop 落地后作废缓存，下一拍立即重取。
  const TERMINAL_HOST_STATUS_TTL_MS = 1500;
  let terminalHostStatusCache = null; // { at, value: object|null }

  async function pullTerminalHostStatus() {
    let value = null;
    try {
      value = await fetchTerminalHostStatus(relayRoot, relayPullToken());
    } catch {
      value = null; // 注入实现抛错与 relay 不可达同等待遇：轮询链不炸
    }
    terminalHostStatusCache = { at: Date.now(), value };
    return value;
  }

  async function getTerminalHostStatusCached() {
    if (terminalHostStatusCache && Date.now() - terminalHostStatusCache.at < TERMINAL_HOST_STATUS_TTL_MS) {
      return terminalHostStatusCache.value;
    }
    return pullTerminalHostStatus();
  }

  async function handleTerminalHostStatus(res) {
    const data = await pullTerminalHostStatus();
    if (!data) return sendJson(res, 200, { ok: true, state: "unknown", pid: null, manualStop: false, lastExit: null });
    sendJson(res, 200, { ok: true, ...normalizeTerminalHostStatus(data) });
  }

  async function handleTerminalHostStart(res) {
    logger?.info("Terminal host start requested from panel control");
    const result = await callTerminalHostAction("start", {}, { token: relayPullToken() });
    if (!result) return sendJson(res, 503, { ok: false, error: "relay_unavailable" });
    terminalHostStatusCache = null;
    const payload = result.body;
    if (payload?.ok === true) return sendJson(res, 200, { ok: true, state: normalizeTerminalHostStatus(payload).state });
    return sendJson(res, result.status || 500, payload ?? { ok: false, error: "terminal_host_start_failed" });
  }

  async function handleTerminalHostStop(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
    }
    logger?.info("Terminal host stop requested from panel control");
    const result = await callTerminalHostAction("stop", body, { token: relayPullToken() });
    if (!result) return sendJson(res, 503, { ok: false, error: "relay_unavailable" });
    terminalHostStatusCache = null;
    const payload = result.body;
    if (payload?.ok === true) return sendJson(res, 200, { ok: true });
    return sendJson(res, result.status || 500, payload ?? { ok: false, error: "terminal_host_stop_failed" });
  }

  // store.json mtime 微缓存。handleStatus 每秒只读 provider 计数，每请求
  // 一次 statSync（元数据读，微秒级）按 mtimeMs:size 校验，不变即复用上次解析
  // 结果。跨进程安全：relay 写 store 走 atomic rename，mtime 必变。
  // 契约：缓存命中返回的是共享 parsed 引用——调用方只读、禁止原地修改。
  // statSync 失败（store.json 缺失）落入 uncached 分支，绝不返回上次 ok:true
  // 缓存（否则 storeOk 外显变化）；只缓存 stat 成功且 ok:true 的结果。
  let storeLoadCache = null; // { path, mtimeMs, size, loaded }
  function loadStoreCached() {
    const storeFile = typeof storePaths?.storeFile === "string" ? storePaths.storeFile : null;
    let st = null;
    if (storeFile) {
      try {
        st = statSync(storeFile);
      } catch {
        st = null; // 缺失/不可读 → uncached，且不得命中旧缓存
      }
    }
    if (st && storeLoadCache
      && storeLoadCache.path === storeFile
      && storeLoadCache.mtimeMs === st.mtimeMs
      && storeLoadCache.size === st.size) {
      return storeLoadCache.loaded;
    }
    const loaded = loadStore(storePaths);
    if (st && loaded.ok) {
      storeLoadCache = { path: storeFile, mtimeMs: st.mtimeMs, size: st.size, loaded };
    }
    return loaded;
  }

  async function handleStatus(res) {
    // Provider count from the store — metadata only, never credentials.
    let providerCount = 0;
    let storeOk = false;
    try {
      const loaded = loadStoreCached();
      if (loaded.ok) {
        storeOk = true;
        providerCount = Object.keys(loaded.store.providers ?? {}).length;
      }
    } catch {
      // store-io is part of the same app dir; a failure here is "store unreadable",
      // surfaced as storeOk:false rather than a crash.
    }
    // Relay lifecycle is owned by relay-process-manager (a separate process).
    // The panel (this process, 47820) reports its own PID + the relay's
    // live status so the UI can render running/stopped/starting + a start button.
    let relay = { status: "unknown", pid: null, port: RELAY_PORT };
    try {
      relay = await getRelayStatusFn(relayRoot);
    } catch (err) {
      logger?.error(`relay status probe failed: ${err.message}`);
    }
    // 终端宿主状态随状态帧下发：真值在 relay（宿主是它的子进程），面板进程本地
    // 没有等价物。走短 TTL 缓存避免秒级轮询翻倍 relay 压力；relay 不可达时报
    // unknown，不拖垮状态帧本身。
    let terminalHost = { state: "unknown", manualStop: false };
    const hostStatus = await getTerminalHostStatusCached();
    if (hostStatus) {
      const normalized = normalizeTerminalHostStatus(hostStatus);
      terminalHost = { state: normalized.state, manualStop: normalized.manualStop };
    }
    sendJson(res, 200, {
      running: relay.status === "running",
      panelPort: 47820,
      pid: process.pid,
      port: RELAY_PORT,
      startTime,
      storeOk,
      providers: providerCount,
      relay,
      terminalHost,
      selfUpdate: selfUpdateStatusFrame(),
    });
  }

  async function handleRelayStatus(res) {
    try {
      const relay = await getRelayStatusFn(relayRoot);
      sendJson(res, 200, { ok: true, relay });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  async function handleRelayStart(res) {
    logger?.info("Relay start requested from panel control");
    try {
      const result = await startRelayFn(relayRoot);
      sendJson(res, result.ok ? 200 : 500, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  async function handleRelayStop(res) {
    logger?.info("Relay stop requested from panel control");
    try {
      const result = await stopRelayFn(relayRoot);
      sendJson(res, result.ok ? 200 : 500, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  async function handleRelayRestart(res) {
    logger?.info("Relay restart requested from panel control");
    try {
      const result = await restartRelayFn(relayRoot);
      sendJson(res, result.ok ? 200 : 500, result);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  // Restart THIS process so the next page load runs the code on disk. Cannot
  // be done in place: the replacement can only bind 47820 after we release it
  // (listenLoopbackPanel returns {reused:true} without serving when the port is
  // taken), and nothing else supervises panel-host — hence the detached helper
  // that waits for the release and spawns the new host. Order matters: answer
  // first, exit after the response has flushed, or the browser sees a dead
  // connection with no way to tell "restarting" from "failed".
  // 自杀换新共用的编排：拉起一次性 helper（等 47820 释放再拉起新 panel-host），
  // 并武装兜底退出。退出时机交给调用方——HTTP 重启钩在响应 flush 上，自更新
  // 监听器没有响应可等，进宽限即退。spawn 失败返回 null：调用方如实应答，不退出。
  // helperOptions 只由自更新换装传入（目标版本的 helper 副本与 runtime node）；
  // 手动重启不传，helper 维持自目录默认语义。
  function startPanelHostReplacement({ onSpawnError, helperOptions } = {}) {
    let scheduled = false;
    let backstopTimer = null;
    const scheduleExit = () => {
      if (scheduled) return;
      scheduled = true;
      if (backstopTimer) clearTimeout(backstopTimer); // the flush landed; no need for the ceiling
      setTimeout(() => exitPanelHostFn(0), PANEL_HOST_EXIT_GRACE_MS);
    };
    try {
      if (helperOptions) spawnPanelHostRestartFn(helperOptions);
      else spawnPanelHostRestartFn();
    } catch (err) {
      onSpawnError?.(err);
      return null;
    }
    backstopTimer = setTimeout(scheduleExit, PANEL_HOST_EXIT_BACKSTOP_MS);
    return scheduleExit;
  }

  async function handlePanelHostRestart(res) {
    if (hostKind !== "panel-host") {
      // The relay is not the control plane, and a lifecycle request it handled
      // would be one process reaching across to kill another. relay-host's
      // /panel redirects to 47820, so this is unreachable from the UI.
      return sendJson(res, 409, {
        ok: false,
        error: "panel host restart must be requested from the control panel on 47820",
      });
    }
    logger?.info("Panel host restart requested from panel control");
    let spawnError = null;
    const scheduleExit = startPanelHostReplacement({ onSpawnError: (err) => { spawnError = err; } });
    if (!scheduleExit) {
      return sendJson(res, 500, { ok: false, error: spawnError?.message ?? "restart helper failed" });
    }
    res.once("finish", scheduleExit);
    sendJson(res, 200, { ok: true, pid: process.pid });
    // Backstop is armed inside startPanelHostReplacement: if the client is gone
    // before the flush completes, "finish" never fires — and the frontend
    // deliberately reads a dropped response as "restart started" (the exit can
    // beat the flush), so it is sitting in its recovery poll waiting for a port
    // we still owe it.
  }

  async function getEnvironmentService() {
    if (!environmentService) {
      const { createEnvironmentService } = await import("../ops/environment-service.mjs");
      environmentService ??= createEnvironmentService({ base });
    }
    return environmentService;
  }

  // ── Agent 可见性（环境检测为唯一真值源）──────────────────────────────
  // 「端点装在本机」沿用关于页同一份检测：任一形态（CLI/桌面）检测到即算在，
  // 全部形态都未找到才算不在；任一形态检测出错按在（fail-open——宁可多显示，
  // 也不能把真实存在的 Agent 藏掉）。快照喂给 skills / prompts 两个会向 Agent
  // 家目录写盘的面（服务创建时闭包注入，始终读最新快照）。检测整体不可用或
  // 客户端清单为空（检测异常形态）时快照为 null：不过滤，一切按可见。
  let endpointVisibility = null;
  let endpointVisibilityRefresh = null; // in-flight 去重：并发请求共享同一次检测
  let endpointVisibilityTimer = null;
  let endpointVisibilityKey; // 变更检测用：undefined=首算前；之后每轮检测后更新（null→"null"）
  let promptsPrewarmed = false; // prewarmPromptsBackfill 仅首调做显式回填（见该方法注释）
  let skillsPrewarmed = false; // prewarmSkillsBackfill 同上（技能面补齐，见该方法注释）
  async function refreshEndpointVisibility() {
    if (endpointVisibilityRefresh) return endpointVisibilityRefresh;
    endpointVisibilityRefresh = (async () => {
      try {
        const service = await getEnvironmentService();
        const state = await service.getState();
        endpointVisibility = deriveVisibleEndpointIds(state.clients);
      } catch {
        endpointVisibility = null;
      } finally {
        endpointVisibilityRefresh = null;
      }
      // 可见集变更钩子（注入面/技能面非变更回填的运行中触发面）：上一轮 key
      // 在册（非首算）且新快照非 null 且 key 变了 → 两个落盘面各回填一次
      // （fire-and-forget，失败静默）。首算不触发——启动回填归
      // prewarmPromptsBackfill / prewarmSkillsBackfill 的显式调用，避免双计；
      // 运行中检测失败翻转（Set→null）不触发——非用户主动路径零写盘，不给未
      // 装端点造文件；检测恢复（null→Set）照触发——补填，无永久漏回填。
      const key = endpointVisibility === null ? "null" : [...endpointVisibility].sort().join(",");
      if (endpointVisibilityKey !== undefined && endpointVisibility !== null && key !== endpointVisibilityKey) {
        try { promptsService?.resync?.(); } catch { /* 钩子失败静默：预设变更路径照旧兜底 */ }
        try { Promise.resolve(skillsService?.catchUp?.()).catch(() => {}); } catch { /* 同上 */ }
      }
      endpointVisibilityKey = key;
    })();
    return endpointVisibilityRefresh;
  }
  const isEndpointVisible = (endpointId) =>
    endpointVisibility === null || endpointVisibility.has(endpointId);
  // 定时刷新让进程长驻期间新装/新卸的 Agent 一分钟内反映到面板；unref 掉，
  // 定时器不单独拖住进程退出。第一个真实（非注入）skills/prompts 服务创建
  // 时与 prewarmPromptsBackfill（panel-host 启动预热）各会启动一次；注入
  // mock 服务、且不调预热的测试永远不会碰到真检测。
  function ensureEndpointVisibilityFreshness() {
    if (endpointVisibilityTimer) return;
    endpointVisibilityTimer = setInterval(() => { refreshEndpointVisibility(); }, 60_000);
    endpointVisibilityTimer.unref?.();
  }

  async function getReleaseService() {
    if (!releaseService) {
      const { createReleaseService } = await import("../ops/release-service.mjs");
      releaseService ??= createReleaseService({ currentVersion: appInfo.version });
    }
    return releaseService;
  }

  // ── git 身份（先行轨道与不一致判定的地基）──────────────────────────────
  // 本地 HEAD：工作树身份在本进程生命周期内不变（换装必重启面板），一次查询终身
  // 复用。镜像安装可能没有 .git——如实 null，调用方按无身份降级。
  let localHeadPromise = null;
  function getLocalHead() {
    localHeadPromise ??= Promise.resolve()
      .then(() => readLocalHeadFn({ appDir: APP_DIR }))
      .catch(() => null);
    return localHeadPromise;
  }
  async function getAppCommit() {
    const head = await getLocalHead();
    return head?.short ?? null;
  }
  // 远端身份（默认分支 HEAD + 全部 v-tag 的 SHA）：ls-remote 一次往返。短缓存让进页
  // 自动检查不吃满速网络，强制检查（refresh=1 / 登记更新 / 回退计划）绕过。
  // 失败或超时如实 null——各调用方降级，不新增报错形态。
  let remoteIdentityCache = { at: 0, value: null };
  async function getRemoteIdentity(force) {
    if (!force && remoteIdentityCache.value && Date.now() - remoteIdentityCache.at < remoteIdentityTtlMs) {
      return remoteIdentityCache.value;
    }
    const value = await Promise.resolve()
      .then(() => readRemoteRefsFn({ repoUrl: APP_REPO_URL }))
      .catch(() => null);
    remoteIdentityCache = { at: Date.now(), value };
    return value;
  }

  // 检查更新的渠道组装（HTTP 面与自动下载、自更新登记共用的唯一口径）：渠道来自
  // 设置项 updateChannel（stable/preview），候选与版本比较都在 release-service；
  // track 与 channel 同值输出（历史消费面读 track）。drift 是「本地安装 vs 官方
  // 发布」的一致性提示：ahead 纯版本比较，offTag 只在本地还有 git 身份时判定
  // （源码安装迁移期），打包安装无 .git、两个维度里后者恒缺省。
  async function getAppUpdateState(force) {
    let channel = DEFAULT_UPDATE_CHANNEL;
    try {
      const value = loadSettings(settingsFile, base).settings.updateChannel;
      if (UPDATE_CHANNELS.includes(value)) channel = value;
    } catch { /* 设置读不出按默认渠道：渠道是便览偏好，不为它冒进 */ }
    const result = await getReleaseService().then((service) => service.getAppUpdate({ force, channel }));
    const drift = await buildStableDrift(result, force);
    return { ...result, track: channel, drift };
  }

  // 不一致家族（先行轨关闭时）：本地版本高于官方最新（ahead），或本地 HEAD 不在
  // 官方发布节点上（off-tag）。有可用更新时不判——更新通道自己会说；无 git 身份
  // 时跳过 HEAD 维度，ahead 仍可判（纯版本号比较）。
  async function buildStableDrift(result, force) {
    if (result.state !== "current" && result.state !== "ahead") return null;
    const ahead = result.state === "ahead";
    const local = await getLocalHead();
    let offTag = null;
    if (local) {
      const remote = await getRemoteIdentity(force);
      if (remote) offTag = ![...remote.tags.values()].includes(local.sha);
    }
    if (!ahead && !offTag) return null;
    return {
      ahead,
      offTag,
      localVersion: appInfo.version,
      remoteVersion: result.release?.version ?? null,
      localCommit: local?.short ?? null,
    };
  }

  // 客户端更新（安装/升级）作业登记。锁按客户端分：npm 全局目录里一个包只有一份
  // 落点，两个并发的同一个包安装会把对方的目录搬走再删（实测 5 次里 2 次把安装搬坏，
  // npm 报 ENOTEMPTY、包清单与命令入口一起消失），所以同一个客户端同时只允许一个
  // 任务，同客户端并发 409。不同客户端各装各的包、互不触碰对方的目录，可以并行——
  // 关于页因此能同时开多个更新，而不是一次只放行一个。
  // 安装跑在脱离面板的进程里，进度记在本机数据目录：关掉或重启面板不会杀掉正在
  // 进行的安装，新面板读同一份记录继续报进度。进程已经不在、记录却还写着进行中
  // 的，按中断收尾，否则这个客户端会被永久锁住。
  const updateJournalDir = clientUpdateDir ?? clientUpdateJournalDir(relayRoot);
  const spawnUpdateWorker = spawnClientUpdateWorkerFn ?? ((request) => spawnClientUpdateWorker(request));
  // 自身更新的 worker 拉起：与客户端更新同一形态（脱离、丢管道、unref）。
  const spawnSelfUpdate = spawnSelfUpdateWorkerFn ?? ((request) => spawnSelfUpdateWorker(request));

  function refreshClientUpdates() {
    reapDeadClientUpdateRuns(updateJournalDir, (pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
  }

  async function handleClientUpdate(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.statusCode ?? 400, { ok: false, error: "bad_request", message: err.message });
    }
    const id = typeof body?.id === "string" ? body.id : null;
    const action = typeof body?.action === "string" ? body.action : null;
    const { clientLifecycleKind, clientLifecycleActions } = await import("../agents/client-lifecycle.mjs");
    const kind = clientLifecycleKind(id);
    if (!id || !kind) {
      return sendJson(res, 404, { ok: false, error: "unknown_client", message: "未找到这个客户端" });
    }
    if (!clientLifecycleActions(id).includes(action)) {
      return sendJson(res, 400, { ok: false, error: "unsupported_action", message: "不支持的操作" });
    }
    refreshClientUpdates();
    const active = runningClientUpdate(updateJournalDir, id);
    if (active) {
      return sendJson(res, 409, {
        ok: false,
        error: "busy",
        message: `已有客户端任务在进行中（${id}），请等待完成`,
      });
    }
    const before = (await getEnvironmentService().then((service) => service.getState()))
      .clients.find((client) => client.id === id);
    // qoder 双区域版：安装记录按 (kind,edition) 最多四条（intl 在前），盲取
    // installations[0] 在只装 CN 的机器上拿到的是 intl 的 not_found 空记录——
    // 更新腿跟随「实际在装的 CLI 行」（第一条有 path 的 CLI 记录）。其余端点
    // 只有一条 CLI 记录，同一谓词命中的就是原来的 installations[0]。
    const installations = before?.installations ?? [];
    const cliRow = installations.find((i) => i?.kind === "cli" && typeof i?.path === "string" && i.path !== "")
      ?? installations.find((i) => i?.kind === "cli")
      ?? installations[0]
      ?? null;
    // 原生自更新的客户端（Grok Build）要把官方最新版本钉进降级安装命令，
    // 所以先读一次官方版本再动手；查不到就只跑它自身的升级命令，不拿 dist-tag 兜底。
    // 查询渠道按被更新那条安装项的 remoteId 取：qoder 的客户端 id 挂在桌面端渠道上，
    // CLI 形态的官方版本要走 CLI 行的 remoteId（intl 是 "qoder-cli"，CN 是
    // "qoder-cli-cn"——更新腿跟随在装 CLI 行，渠道自然随区域版走）。remoteId
    // 显式为 null 的记录＝没有可核验的官方版本源（zcode CLI 同一条纪律），不发起
    // 钉版查询——qoder 原生腿没有 npm 兜底，targetVersion 只用于收尾比对。
    const remoteId = cliRow === null ? id : (cliRow.remoteId === null ? null : (cliRow.remoteId ?? id));
    const targetVersion = kind === "native" && remoteId !== null
      ? await getReleaseService()
        .then((service) => service.getClientLatest(remoteId))
        .then((data) => (data?.state === "ok" ? data.version : null))
        .catch(() => null)
      : null;
    const runId = randomUUID();
    const run = {
      runId,
      clientId: id,
      action,
      state: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      workerPid: null,
      targetVersion,
      commandPath: cliRow?.path ?? null,
      beforeVersion: cliRow?.version ?? null,
      // 逐形态 before 版本与 beforeVersion 是同一刻快照：worker 不再自己读。
      beforeByForm: Object.fromEntries((before?.installations ?? []).map((i) => [i.kind, i.version ?? null])),
    };
    // 先落盘再拉起：进程抢在登记之前退出时，不能留下一个没有记录的安装。
    writeClientUpdateRun(updateJournalDir, run);
    let workerPid = null;
    try {
      workerPid = spawnUpdateWorker({ runId, journalDir: updateJournalDir });
    } catch {
      workerPid = null;
    }
    if (!Number.isInteger(workerPid) || workerPid <= 0) {
      writeClientUpdateRun(updateJournalDir, {
        ...run,
        state: "done",
        finishedAt: new Date().toISOString(),
        result: { outcome: "failed", message: "更新失败，请重新检测确认结果" },
      });
      return sendJson(res, 500, { ok: false, error: "spawn_failed", message: "更新失败，请重新检测确认结果" });
    }
    writeClientUpdateRun(updateJournalDir, { ...run, workerPid });
    return sendJson(res, 202, { ok: true, runId, clientId: id, action });
  }

  function handleClientUpdateStatus(res, runId) {
    refreshClientUpdates();
    const run = readClientUpdateRun(updateJournalDir, runId);
    if (!run) {
      return sendJson(res, 404, { ok: false, error: "unknown_run", message: "没有找到这个更新任务，请重新检测确认结果" });
    }
    return sendJson(res, 200, clientUpdateStatus(run));
  }

  function handleClientUpdatesActive(res) {
    refreshClientUpdates();
    const runs = listClientUpdateRuns(updateJournalDir)
      // 自身更新记录与客户端更新同住一个 journal 目录，但接回通道是它自己的
      // /api/self-update/active——这里若把它放出去，关于页会把同一条任务接回两次，
      // 结论提示也跟着弹两次。
      .filter((run) => run.state === "running" && run.clientId !== SELF_UPDATE_CLIENT_ID)
      .map((run) => clientUpdateStatus(run));
    return sendJson(res, 200, { ok: true, runs });
  }

  // ── 自身更新（下载 → 应用 两步）──────────────────────────────────────
  // 目标版本与「检查更新」同源：releaseService.getAppUpdate 给出的 release
  // （tag + 版本，预览版/稳定版渠道判定都在那一层）。执行跑在脱离 worker 里
  // （app-self-update.mjs），按记录里的 step 分两阶段：download 只把目标 tag
  // 浅拉进本地仓库并核版本（不动工作树、不动进程），完成后记录停在
  // 「已下载待应用」（phase=staged）；apply 由用户再点一次触发，做换装、装
  // 依赖、重启 relay，最后等本进程经 startPanelHostReplacement 退场、新面板接管。
  // journal 复用 client-updates 目录与记录形态：running 记录即单飞锁，worker
  // 崩溃由既有惰性 reap 收割；多出来的 phase 字段是 worker → 监听器/页面的进度通道。
  const SELF_UPDATE_WATCH_MS = 1000;
  let selfUpdateWatchTimer = null;

  function selfUpdateStatusPayload(run) {
    return { ...clientUpdateStatus(run), phase: run.phase ?? null, step: run.step ?? "download", channel: run.channel === "preview" ? "preview" : "stable", targetVersion: run.targetVersion ?? null, targetTag: run.targetTag ?? null };
  }

  // 状态帧捎带（/api/status 的 selfUpdate 字段）：页面级观察者的唯一数据源——
  // 关于页之外的完成提示与换装接管都从这一帧读，不新增轮询请求。/api/status 是
  // 秒级热路径，journal 读取走短 TTL 缓存（与终端宿主状态帧同一手法）；有
  // running 记录返回它，否则返回 15 分钟内最近一条 done（新完成的结论让观察者
  // 补一次提示），再没有就 null。读取失败按 null 处理，不拖垮状态帧本身。
  const SELF_UPDATE_FRAME_TTL_MS = 3000;
  let selfUpdateFrameCache = null; // { at, value }
  function selfUpdateStatusFrame() {
    const at = Date.now();
    if (selfUpdateFrameCache && at - selfUpdateFrameCache.at < SELF_UPDATE_FRAME_TTL_MS) return selfUpdateFrameCache.value;
    let value = null;
    try {
      refreshClientUpdates();
      const runs = listClientUpdateRuns(updateJournalDir).filter((run) => run.clientId === SELF_UPDATE_CLIENT_ID);
      const running = runs.find((run) => run.state === "running") ?? null;
      if (running) {
        value = selfUpdateStatusPayload(running);
      } else {
        const recent = runs
          .filter((run) => run.state === "done" && run.finishedAt && at - Date.parse(run.finishedAt) <= 15 * 60 * 1000)
          .sort((a, b) => String(b.finishedAt ?? "").localeCompare(String(a.finishedAt ?? "")))[0] ?? null;
        value = recent ? selfUpdateStatusPayload(recent) : null;
      }
    } catch {
      value = null;
    }
    selfUpdateFrameCache = { at, value };
    return value;
  }

  // 最近一条「已下载待应用」的记录（finishedAt 最新的为准）。有效性现场判定：
  // 目标不比当前身份更新的记录视为过期——稳定/回退轨目标版本 ≤ 当前版本（下载后
  // 本地经别的途径已经到过或超过它），先行轨目标提交已是本地 HEAD。过期当场写上
  // stale 标记，之后不再捞起：横幅与「应用更新」按钮随之消失，应用端点因找不到
  // staged 而拒绝——陈旧记录从此没有机会把工作树换回旧版（本地领先远端时的降级）。
  async function findStagedSelfUpdate() {
    const staged = listClientUpdateRuns(updateJournalDir)
      .filter((run) => run.clientId === SELF_UPDATE_CLIENT_ID && run.state === "done" && run.result?.outcome === "downloaded" && run.stale !== true)
      .sort((a, b) => String(b.finishedAt ?? "").localeCompare(String(a.finishedAt ?? "")))[0] ?? null;
    if (!staged) return null;
    const reason = await stagedRunStaleReason(staged);
    if (!reason) return staged;
    writeClientUpdateRun(updateJournalDir, { ...staged, stale: true, staleReason: reason, staleAt: new Date().toISOString() });
    return null;
  }
  async function stagedRunStaleReason(run) {
    const target = run.targetVersion;
    if (typeof target !== "string") return "no_target_version";
    const order = compareVersionsDefault(appInfo.version, target);
    return order !== null && order >= 0 ? "target_not_newer" : null;
  }

  // 登记 + 拉起下载 worker。渠道与目标版本一起登记（channel 与检查更新同源）；
  // worker 凭 journal 里的 appDir/installRoot/relayRoot 定位安装根与数据根。
  // HTTP 面与自动下载调度共用；返回登记好的 run，拉起失败时记录如实落 failed
  // 并返回 null。autoApply 只由用户一键确认的入口置真：worker 在下载核验通过后
  // 原地续跑应用段；自动下载调度不带它（只下载，绝不自动应用）。
  function registerSelfUpdateDownload({ channel = DEFAULT_UPDATE_CHANNEL, targetVersion = null, targetTag = null, autoApply = false }) {
    const runId = randomUUID();
    let installRoot = null;
    try { installRoot = resolveInstallRoot({ appRoot: APP_DIR, env: base }); } catch { installRoot = null; }
    const run = {
      runId,
      clientId: SELF_UPDATE_CLIENT_ID,
      action: "update",
      step: "download",
      state: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      workerPid: null,
      channel: channel === "preview" ? "preview" : "stable",
      autoApply: autoApply === true,
      targetVersion,
      targetTag,
      beforeVersion: appInfo.version,
      appDir: APP_DIR,
      installRoot,
      relayRoot,
      phase: "staging",
    };
    // 先落盘再拉起：进程抢在登记之前退出时，不能留下一个没有记录的安装。
    writeClientUpdateRun(updateJournalDir, run);
    let workerPid = null;
    try {
      workerPid = spawnSelfUpdate({ runId, journalDir: updateJournalDir });
    } catch {
      workerPid = null;
    }
    if (!Number.isInteger(workerPid) || workerPid <= 0) {
      writeClientUpdateRun(updateJournalDir, {
        ...run,
        state: "done",
        finishedAt: new Date().toISOString(),
        result: { outcome: "failed", message: "更新未能启动，请稍后重试" },
      });
      return null;
    }
    writeClientUpdateRun(updateJournalDir, { ...run, workerPid });
    return run;
  }

  async function handleSelfUpdateStart(req, res) {
    if (hostKind !== "panel-host") {
      // 与 panel-host/restart 同一条红线：relay 副本只是 API 面，换装自杀必须
      // 由 47820 的控制面自己做。
      return sendJson(res, 409, { ok: false, error: "self update must be requested from the control panel on 47820" });
    }
    let update = null;
    try {
      update = await getAppUpdateState(true);
    } catch {
      update = null;
    }
    // 按 release 的 version/tag 登记（渠道与检查更新同源）；一键入口带
    // autoApply——用户确认弹层里授权的就是「下载并应用」，worker 一条道跑完。
    if (update?.state !== "update_available" || !update.release?.tag || !update.release?.version) {
      return sendJson(res, 409, { ok: false, error: "no_update", message: "当前没有可安装的更新，请先检查更新" });
    }
    refreshClientUpdates();
    if (runningClientUpdate(updateJournalDir, SELF_UPDATE_CLIENT_ID)) {
      return sendJson(res, 409, { ok: false, error: "busy", message: "已有更新任务在进行中，请等待完成" });
    }
    const run = registerSelfUpdateDownload({ channel: update.channel, targetVersion: update.release.version, targetTag: update.release.tag, autoApply: true });
    if (!run) {
      return sendJson(res, 500, { ok: false, error: "spawn_failed", message: "更新未能启动，请稍后重试" });
    }
    // 一键入口与 apply 入口同型：worker 一条道跑到换装点，等的就是监听器这一枪。
    armSelfUpdateWatcher();
    return sendJson(res, 202, { ok: true, runId: run.runId, clientId: SELF_UPDATE_CLIENT_ID, action: "update", step: "download", channel: run.channel, targetVersion: run.targetVersion });
  }

  // 应用已下载的更新：同一条记录翻回 running、step=apply，worker 以同一 runId 再起。
  // body.runId 钉住要应用的那条（防「点应用时下载刚换了新目标」的错位）。
  async function handleSelfUpdateApply(req, res) {
    if (hostKind !== "panel-host") {
      return sendJson(res, 409, { ok: false, error: "self update must be requested from the control panel on 47820" });
    }
    const body = await readJsonBody(req);
    const wantRunId = typeof body?.runId === "string" ? body.runId : null;
    refreshClientUpdates();
    if (runningClientUpdate(updateJournalDir, SELF_UPDATE_CLIENT_ID)) {
      return sendJson(res, 409, { ok: false, error: "busy", message: "已有更新任务在进行中，请等待完成" });
    }
    const staged = await findStagedSelfUpdate();
    if (!staged || (wantRunId && staged.runId !== wantRunId)) {
      return sendJson(res, 409, { ok: false, error: "no_staged", message: "没有已下载待应用的更新，请先检查更新" });
    }
    const next = {
      ...staged,
      step: "apply",
      state: "running",
      phase: "installing",
      result: null,
      finishedAt: null,
      startedAt: new Date().toISOString(),
      workerPid: null,
    };
    writeClientUpdateRun(updateJournalDir, next);
    let workerPid = null;
    try {
      workerPid = spawnSelfUpdate({ runId: staged.runId, journalDir: updateJournalDir });
    } catch {
      workerPid = null;
    }
    if (!Number.isInteger(workerPid) || workerPid <= 0) {
      // 拉起失败：记录翻回「已下载待应用」，不吞掉这次已下载的成果。
      writeClientUpdateRun(updateJournalDir, staged);
      return sendJson(res, 500, { ok: false, error: "spawn_failed", message: "更新未能启动，请稍后重试" });
    }
    writeClientUpdateRun(updateJournalDir, { ...next, workerPid });
    armSelfUpdateWatcher();
    return sendJson(res, 202, { ok: true, runId: staged.runId, clientId: SELF_UPDATE_CLIENT_ID, action: "update", step: "apply", channel: staged.channel === "preview" ? "preview" : "stable", targetVersion: staged.targetVersion });
  }

  function handleSelfUpdateRunStatus(res, runId) {
    refreshClientUpdates();
    const run = readClientUpdateRun(updateJournalDir, runId);
    if (!run || run.clientId !== SELF_UPDATE_CLIENT_ID) {
      return sendJson(res, 404, { ok: false, error: "unknown_run", message: "没有找到这个更新任务" });
    }
    return sendJson(res, 200, selfUpdateStatusPayload(run));
  }

  async function handleSelfUpdateActive(res) {
    refreshClientUpdates();
    const runs = listClientUpdateRuns(updateJournalDir)
      .filter((run) => run.state === "running" && run.clientId === SELF_UPDATE_CLIENT_ID)
      .map((run) => selfUpdateStatusPayload(run));
    const staged = await findStagedSelfUpdate();
    return sendJson(res, 200, { ok: true, runs, staged: staged ? selfUpdateStatusPayload(staged) : null });
  }

  // 最近一次自身更新结论：换装后的新页面靠它把最终结局（尤其 Relay 子句）补显
  // 一次——旧页面在换装瞬间带走一切，结论不能只活在那最后一帧里。
  function handleSelfUpdateLast(res) {
    refreshClientUpdates();
    const last = listClientUpdateRuns(updateJournalDir)
      .filter((run) => run.clientId === SELF_UPDATE_CLIENT_ID && run.state === "done")
      .sort((a, b) => String(b.finishedAt ?? "").localeCompare(String(a.finishedAt ?? "")))[0] ?? null;
    if (!last) return sendJson(res, 404, { ok: false, error: "no_runs" });
    return sendJson(res, 200, selfUpdateStatusPayload(last));
  }

  // 「自动检测并下载更新」（设置项，默认关）：面板常驻期间按拍节检查，有更新且
  // 没有在跑/待应用的任务就登记一次下载。只走 download 阶段，绝不自动应用。
  async function maybeAutoDownloadSelfUpdate() {
    if (hostKind !== "panel-host") return;
    try {
      if (loadSettings(settingsFile, base).settings.autoDownloadUpdates !== true) return;
    } catch {
      return; // 设置读不出就不动：自动下载是便览功能，不为它冒险
    }
    let update = null;
    try {
      update = await getAppUpdateState(false);
    } catch {
      return;
    }
    if (update?.state !== "update_available" || !update.release?.tag || !update.release?.version) {
      return;
    }
    refreshClientUpdates();
    if (runningClientUpdate(updateJournalDir, SELF_UPDATE_CLIENT_ID)) return;
    if (await findStagedSelfUpdate()) return;
    const run = registerSelfUpdateDownload({ channel: update.channel, targetVersion: update.release.version, targetTag: update.release.tag });
    if (run) {
      logger?.info(`Self update auto-download registered: ${run.targetTag}`);
    } else {
      logger?.warn("Self update auto-download failed to spawn its worker");
    }
  }

  function firePanelSwap(run) {
    stopSelfUpdateWatcher();
    logger?.info("Self update reached swap phase; scheduling panel host replacement");
    const scheduleExit = startPanelHostReplacement({ helperOptions: swapHelperOptions(run), onSpawnError: (err) => logger?.error(`Self update restart helper failed: ${err?.message}`) });
    if (scheduleExit) scheduleExit(); // 没有响应 flush 可等：进宽限即退
    return true;
  }

  // 换装场景拉起的 helper 必须是目标版本的副本：自目录（旧版）helper 复活的是旧版
  // 面板，与 worker 拉起的目标面板撞端口即 reused 静默退场，走向回滚删目录。
  // 布局与 worker 同源：versions/<target>/app ＋ versions/<target>/runtime/node.exe
  // （app-self-update.mjs 的 targetAppRoot/targetNodePath）。installRoot 解析不出来
  // （开发检出、记录缺 installRoot）就回退自目录默认语义——helper 起码能把面板拉回
  // 来，worker 的健康探测链随后如实判定结局。
  function swapHelperOptions(run) {
    const targetVersion = typeof run?.targetVersion === "string" ? run.targetVersion : null;
    if (!targetVersion) return null;
    let installRoot = null;
    try {
      installRoot = resolveInstallRoot({ appRoot: APP_DIR, env: { ...base, ANYSWITCH_INSTALL_ROOT: run?.installRoot ?? base?.ANYSWITCH_INSTALL_ROOT } });
    } catch {
      installRoot = null;
    }
    if (!installRoot) {
      logger?.warn("Self update swap: install root unavailable; restart helper falls back to its own directory");
      return null;
    }
    const versionRoot = join(installRoot, "versions", targetVersion);
    return {
      scriptPath: join(versionRoot, "app", "src", "panel", "panel-host-restart-helper.mjs"),
      execPath: join(versionRoot, "runtime", "node.exe"),
    };
  }

  // 换装监听器：worker 把阶段推到 ready-to-restart / waiting-panel 后，等的就是
  // 这一枪——拉起 helper 并按宽限自退。本进程已是目标身份时绝不点火：换装后的
  // 新面板接管时会扫到进行中的 run（worker 正在验证复活），点火等于自杀刚接班
  // 的自己。定时器只在有进行中的自更新任务时存在。
  function stopSelfUpdateWatcher() {
    if (selfUpdateWatchTimer !== null) {
      selfUpdateWatchCancelFn(selfUpdateWatchTimer);
      selfUpdateWatchTimer = null;
    }
  }

  function pumpSelfUpdateWatcher() {
    if (hostKind !== "panel-host") return false;
    let run = null;
    try {
      refreshClientUpdates();
      run = runningClientUpdate(updateJournalDir, SELF_UPDATE_CLIENT_ID);
    } catch {
      run = null;
    }
    if (!run) {
      stopSelfUpdateWatcher();
      return false;
    }
    const atSwap = run.phase === "ready-to-restart" || run.phase === "waiting-panel";
    if (!atSwap) return false;
    if (appInfo.version === run.targetVersion) return false;
    return firePanelSwap(run);
  }

  function armSelfUpdateWatcher() {
    if (hostKind !== "panel-host" || selfUpdateWatchTimer !== null) return;
    selfUpdateWatchTimer = selfUpdateWatchScheduleFn(pumpSelfUpdateWatcher, SELF_UPDATE_WATCH_MS);
  }

  // 面板启动时接管：上一个进程可能死在自更新进行中（手动重启、崩溃）。有进行中的
  // 自更新任务就把监听器重新布上——worker 在换装阶段等的正是这一枪。
  if (hostKind === "panel-host") {
    try {
      refreshClientUpdates();
      if (runningClientUpdate(updateJournalDir, SELF_UPDATE_CLIENT_ID)) armSelfUpdateWatcher();
    } catch { /* journal 尚不存在：无需接管 */ }
    // 「自动检测并下载更新」的常驻拍节：首开一拍 + 每 6 小时。开关每拍现读设置。
    // 只有显式传入调度器才布点——见注入项注释（单测到处建路由器，不能默认挂真定时器）。
    selfUpdateAutoDownloadScheduleFn?.(() => maybeAutoDownloadSelfUpdate());
  }

  // Push the current store to every agent endpoint config (zcode, dsh, pi,
  // kimi, qoder, codex, opencode, grok). Runs the standalone sync runner so the
  // merge logic loads from disk — catalog-writer fixes apply here without a
  // panel/relay restart.
  async function handleAgentSync(res) {
    logger?.info("agent endpoint sync requested from panel");
    try {
      const { parseSyncSummaryLine, SYNC_RESULT_PREFIX } = await import("../agents/agent-sync.mjs");
      // 同步进程把那行机器可读摘要混在 stdout 里回传：它是给前端解析用的，不该
      // 出现在用户看的实时输出里，交给子进程前先把这行从日志里滤掉。
      const uiLogger = logger
        ? {
            info: (message) => {
              if (!String(message).includes(SYNC_RESULT_PREFIX)) logger.info?.(message);
            },
            warn: (message) => logger.warn?.(message),
            error: (message) => logger.error?.(message),
          }
        : null;
      const result = await spawnAgentSyncFn({ port: RELAY_PORT, logger: uiLogger });
      // 失败上屏的落盘点（source "manual"）：结果写进 sync-status.json，面板轮询
      // 渲染「上次同步未成功」。运行日志关掉时日志行会被活闸门丢弃，这份文件是
      // 失败最后剩下的可见面。落盘失败不影响本路由的响应。
      try {
        writeSyncStatus(relayRoot, syncStatusFromResult(result, "manual"));
      } catch (err) {
        logger?.warn?.(`sync status write failed: ${err.message}`);
      }
      // 接线状态可能刚变过（同步就是接线面的落盘动作）——垫片对账跟上，让终
      // 端命令门牌与面板所见一致。fire-and-forget：对账是外围设施，不拖慢同
      // 步按钮的响应，失败也不翻红本次同步。
      if (reconcileShimsFn) {
        Promise.resolve(reconcileShimsFn({ log: (level, message) => logger?.[level]?.(message) }))
          .catch((error) => logger?.warn?.(`shim reconcile failed (non-fatal): ${error?.message ?? error}`));
      }
      // 同步进程在 stdout 上留了一行机器可读摘要。个别端点写不进去不再算整次
      // 失败：其余端点已经同步好，按钮只把没写进去的端点报出来。仓库数据读不
      // 出来或同步进程自己崩了，才是真的失败。
      const summary = parseSyncSummaryLine(result.stdout);
      const ok = summary ? summary.ok : result.ok;
      sendJson(res, ok ? 200 : 500, {
        ok,
        failed: summary?.failed ?? [],
        synced: summary?.synced ?? [],
        codexCatalog: summary?.codexCatalog,
        error: ok ? undefined : "同步没能完成，请稍后重试",
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  // 最近一次同步的结果（sync-status.json，每次同步后落盘）。文件不存在或读不出
  // ＝「无从报告」：按无异常返回 ok:true/at:null，前端据此不渲染任何提示——
  // 这份文件不是错误证据，读不出来本身也不构成一次失败。
  function handleSyncStatus(res) {
    const status = readSyncStatus(relayRoot);
    if (!status) return sendJson(res, 200, { ok: true, at: null, failed: [], synced: [] });
    return sendJson(res, 200, status);
  }

  // Log ingest for per-launch Claude relays. Each Claude Code session runs its
  // own relay process on an ephemeral port with no stderr file of its own;
  // without this endpoint its keep-alive retries and stream faults are
  // invisible in the panel's 实时输出. The entry re-enters this logger's bus
  // (sink + SSE fan-out), so bridged viewers see it like any resident-relay
  // entry. Strict level validation: a garbage level must 400, never log.
  //
  // An over-length message is truncated with a tail marker, never rejected: the
  // main sender is reportMaskedPanelError in panel.js, whose whole purpose is
  // landing a folded server original (an HTML error page runs long), and its
  // fire-and-forget .catch swallows a 400 — the line would vanish without a
  // trace (audit A8).
  const INGEST_MESSAGE_MAX = 2000;
  async function handleLogIngest(req, res) {
    if (!logger) {
      sendJson(res, 200, { ok: true });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const level = body?.level;
      const message = body?.message;
      if (level !== "info" && level !== "warn" && level !== "error") {
        sendJson(res, 400, { ok: false, error: "level must be info, warn or error" });
        return;
      }
      if (typeof message !== "string" || message.length === 0) {
        sendJson(res, 400, { ok: false, error: "message must be a non-empty string" });
        return;
      }
      const logged = message.length > INGEST_MESSAGE_MAX
        ? `${message.slice(0, INGEST_MESSAGE_MAX)} … [truncated, original ${message.length} chars]`
        : message;
      logger[level](logged);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, { ok: false, error: err.message });
    }
  }

  // 真清空: wiping the in-memory history AND telling live viewers means a
  // refresh can no longer resurrect cleared logs, and every open panel window
  // empties together. On-disk log files are archival and stay untouched.
  function handleLogClear(res) {
    if (!logger?.clear) {
      sendJson(res, 200, { ok: true });
      return;
    }
    try {
      logger.clear();
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  function handleLogsSSE(res, req) {
    // 记录关着时这条流永远不会有内容：直接 204 收尾，比挂一条只会干等的 SSE 诚实。
    if (typeof logger.isEnabled === "function" && !logger.isEnabled()) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    // 必须显式冲头。本端点在没有历史可重放时一个字节都不写，而浏览器要等响应头落地
    // 才算建连成功：不冲头就会一直停在「正在重连」，直到下一条日志写入才恢复（点完
    // 「清空」再刷新页面正是这个形状）。中继侧的同类端点早已这么做，这份漏了。
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    // 建流第一帧先对齐：清空指令只扇出给清空那一刻在连的订阅者、永不进历史，断线
    // 窗口（面板宿主重启、休眠唤醒）重连后的重放里没有它，已清空的旧行与去重簿
    // 会滞留到自然滚掉。先投一帧与 logger.clear 同形的控制帧，等于把「以当前缓
    // 冲为准」定为连接契约的第一句，客户端收帧归零后重放。代价：纯断线重连也
    // 整列淡出再重进场一轮，与换级别重连同款动效。不走 writeEntryFrame——历史
    // 行才过级别闸门，清空是控制操作，与 logger.mjs 的 clear 永不闸门同语义。
    res.write(`data: ${JSON.stringify({ ts: Date.now(), type: "clear" })}\n\n`);
    // 级别过滤只发生在这一个出口。写入侧照旧全量：日志文件与环形缓冲都不因用户选了
    // 高级别而少一行，档案是排障时唯一的凭据。逐帧现读闸门，是为了让已经打开的其它
    // 窗口不必重连就不再收到低于门槛的新行；它们屏幕上已经显示出去的旧行，随客户端
    // 500 条上限自然滚掉。清空帧没有 level，判定一律放行——它不是日志。
    const writeEntryFrame = (entry) => {
      if (!logLevelAllows(entry.level, logLevelGate())) return;
      res.write(`data: ${JSON.stringify(entry)}\n\n`);
    };
    // Replay history for late joiners, then stream live entries.
    for (const entry of logger.getHistory()) {
      writeEntryFrame(entry);
    }
    const unsubscribe = logger.subscribe((entry) => {
      try {
        writeEntryFrame(entry);
      } catch {
        // socket gone; unsubscribe will happen on close below
      }
    });
    const cleanup = () => unsubscribe();
    req.on("close", cleanup);
    req.on("error", cleanup);
  }

  // 活跃真值浏览器出口。与日志流同型：GET 免 token（loopback 是网络边界，
  // 只有写操作才过 CSRF 闸）。客户端建连即收到桥缓存的当前快照整帧对齐，其后
  // 逐帧转发桥事件；relay 侧的注释心跳行由桥原样直通，保浏览器侧连接。
  let agentsActivityBridgeInstance = agentsActivityBridge;
  function getAgentsActivityBridge() {
    if (!agentsActivityBridgeInstance) agentsActivityBridgeInstance = startRelayActivityBridge(storePaths.root);
    return agentsActivityBridgeInstance;
  }

  function handleAgentsActivitySSE(res, req) {
    const bridge = getAgentsActivityBridge();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify(bridge.snapshotFrame())}\n\n`);
    const unsubscribe = bridge.subscribe((block) => {
      try {
        res.write(block);
      } catch {
        // socket gone; unsubscribe will happen on close below
      }
    });
    const cleanup = () => unsubscribe();
    req.on("close", cleanup);
    req.on("error", cleanup);
  }

  async function handleAutostartStatus(res) {
    const enabled = await isAutostartEnabled();
    sendJson(res, 200, { enabled });
  }

  async function handleAutostartEnable(res) {
    const result = await enableAutostart();
    sendJson(res, result.ok ? 200 : 500, { ok: result.ok, error: result.error ?? null });
  }

  async function handleAutostartDisable(res) {
    const result = await disableAutostart();
    sendJson(res, result.ok ? 200 : 500, { ok: result.ok, error: result.error ?? null });
  }

  async function handleDesktopShortcutCreate(res) {
    const result = await createDesktopShortcut();
    sendJson(res, result.ok ? 200 : 500, { ok: result.ok, error: result.error ?? null });
  }

  // 状态检测的号池聚合：号池是单一统计单元，按 store 的 pools 把池行和
  // 成员直连行（过渡期存量客户端仍指成员渠道）合并为每 (池, 模型) 一行，
  // 尝试级口径——成功、失败尝试都计入。计数/延迟/缓存命中率按 total 加权
  // 重建；ttftMs 同样按 total 加权，但 null（无样本）侧按 0 权重忽略，两侧
  // 皆 null 时为 null；cells 逐桶合并（ok 由 n×rate 反推）。store 读不出或池已解除时
  // 原样透传，非池渠道行不受影响。池 id 与成员 id 撞名无害：两条路径都
  // 归并到同一池行。
  function annotateStabilityModels(models) {
    if (!Array.isArray(models)) return models;
    let store;
    try {
      const loaded = loadStore(storePaths);
      if (!loaded.ok) return models;
      store = loaded.store;
    } catch {
      return models;
    }
    const pools = store.pools ?? {};
    if (Object.keys(pools).length === 0) return models;
    const poolNameById = new Map();
    const memberToPool = new Map();
    for (const [poolId, pool] of Object.entries(pools)) {
      poolNameById.set(poolId, pool.displayName || poolId);
      for (const memberId of pool.members ?? []) memberToPool.set(memberId, poolId);
    }
    // success-rate thresholds mirror model-stability.mjs so re-derived rows
    // keep the same traffic-light semantics as relay-computed ones.
    const statusOf = (rate) => (rate >= 85 ? "green" : rate >= 70 ? "yellow" : "red");
    const rowTotal = (m) => Number(m?.total) || 0;
    const plain = [];
    const poolRows = new Map();
    for (const m of models) {
      const provider = typeof m?.provider === "string" ? m.provider : "";
      if (!provider || typeof m?.model !== "string") {
        plain.push(m);
        continue;
      }
      const poolId = poolNameById.has(provider)
        ? provider
        : (memberToPool.get(provider) ?? null);
      if (poolId === null) {
        plain.push(m);
        continue;
      }
      const key = `${poolId}\0${m.model}`;
      const total = rowTotal(m);
      const cells = Array.isArray(m.cells)
        ? m.cells.map((c) => ({
          n: Number(c?.n) || 0,
          ok: ((Number(c?.n) || 0) * (Number(c?.rate) || 0)) / 100,
        }))
        : [];
      let row = poolRows.get(key);
      if (!row) {
        row = {
          model: m.model,
          poolId,
          poolName: poolNameById.get(poolId),
          total: 0,
          ok: 0,
          latencyWeighted: 0,
          cacheWeighted: 0,
          ttftWeighted: 0,
          ttftWeight: 0,
          cells: [],
        };
        poolRows.set(key, row);
      }
      row.total += total;
      row.ok += (total * (Number(m.successRate) || 0)) / 100;
      row.latencyWeighted += (Number(m.latencyMs) || 0) * total;
      row.cacheWeighted += (Number(m.cacheHit) || 0) * total;
      // ttftMs 为 null 表示该侧无样本：按 0 权重忽略，不稀释有样本的一侧。
      if (typeof m.ttftMs === "number" && Number.isFinite(m.ttftMs)) {
        row.ttftWeighted += m.ttftMs * total;
        row.ttftWeight += total;
      }
      while (row.cells.length < cells.length) row.cells.push({ n: 0, ok: 0 });
      for (let i = 0; i < cells.length; i += 1) {
        row.cells[i].n += cells[i].n;
        row.cells[i].ok += cells[i].ok;
      }
    }
    const merged = Array.from(poolRows.values(), (row) => {
      const total = row.total;
      const successRate = total > 0 ? (row.ok / total) * 100 : 0;
      return {
        model: row.model,
        provider: row.poolId,
        poolId: row.poolId,
        poolName: row.poolName,
        total,
        successRate: total > 0 ? Number(successRate.toFixed(1)) : 0,
        status: total > 0 ? statusOf(successRate) : "gray",
        latencyMs: total > 0 ? Math.round(row.latencyWeighted / total) : 0,
        cacheHit: total > 0 ? Number((row.cacheWeighted / total).toFixed(1)) : 0,
        ttftMs: row.ttftWeight > 0 ? Math.round(row.ttftWeighted / row.ttftWeight) : null,
        cells: row.cells.map((c) => {
          const rate = c.n > 0 ? (c.ok / c.n) * 100 : 0;
          return {
            n: c.n,
            rate: c.n > 0 ? Number(rate.toFixed(1)) : 0,
            status: c.n > 0 ? statusOf(rate) : "idle",
          };
        }),
      };
    });
    return [...plain, ...merged].sort((a, b) => rowTotal(b) - rowTotal(a));
  }

  // Last successful relay stability pull: { at, snap }. A failed pull (relay
  // restart window / 1500ms budget timeout / token-rotation race) must not be
  // answered from this process's own collector in panel-host form — it sees no
  // traffic and never loads the sidecar, so its stability tracker is always
  // empty, and the previous behavior turned "pull failed" into an ok-shaped
  // models:[] that the frontend rendered as real "no calls in 8h" (2026-11-17
  // report: board status card + channel-row availability blanked together).
  // The 8h rolling window tolerates far wider staleness than the agents' 5s:
  // one 10-minute bucket keeps a blip invisible without masking a real outage.
  // Beyond the window the local collector path stays (relay-host / per-launch
  // forms DO have real data there); a stale frame carries stale: true.
  const PULLED_STABILITY_STALE_MAX_MS = 10 * 60 * 1000;
  let lastPulledStability = null;

  async function handleModelStability(res) {
    const token = relayPullToken();
    const pulled = await fetchRelayStability(relayRoot, token);
    if (pulled) {
      lastPulledStability = { at: Date.now(), snap: pulled };
      return sendJson(res, 200, { ok: true, ...pulled, models: annotateStabilityModels(pulled.models) });
    }
    if (lastPulledStability && Date.now() - lastPulledStability.at <= PULLED_STABILITY_STALE_MAX_MS) {
      const snap = lastPulledStability.snap;
      return sendJson(res, 200, { ok: true, ...snap, stale: true, models: annotateStabilityModels(snap.models) });
    }
    if (!metricsCollector?.getModelStability) {
      sendJson(res, 200, { ok: true, window: "8h", buckets: 48, models: [] });
      return;
    }
    try {
      const snap = metricsCollector.getModelStability();
      sendJson(res, 200, { ok: true, ...snap, models: annotateStabilityModels(snap.models) });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  // 监测页「当前落在第几跳/退避剩余重试时间」:proxy the resident relay's
  // merged route-chain runtime. Pull failure (no local source: chain state only
  // exists inside relay handler processes) serves the last pull for a short
  // window — a restart resets the relay's chain state anyway, so the window only
  // has to cover the restart gap itself, and the relay's own post-restart
  // answer (even an emptier one) is the new truth. Beyond it, an empty map.
  const PULLED_CHAIN_RUNTIME_STALE_MAX_MS = 60 * 1000;
  let lastPulledChainRuntime = null;

  async function handleRouteChainRuntime(res) {
    const token = relayPullToken();
    const pulled = await fetchRelayChainRuntime(relayRoot, token);
    if (pulled) {
      lastPulledChainRuntime = { at: Date.now(), payload: pulled };
      return sendJson(res, 200, { ok: true, endpoints: pulled.endpoints });
    }
    if (lastPulledChainRuntime && Date.now() - lastPulledChainRuntime.at <= PULLED_CHAIN_RUNTIME_STALE_MAX_MS) {
      return sendJson(res, 200, { ok: true, endpoints: lastPulledChainRuntime.payload.endpoints, stale: true });
    }
    sendJson(res, 200, { ok: true, endpoints: {} });
  }

  // Last authoritative relay snapshot: { at, agents }. A failed pull means
  // either "relay unreachable" or "relay answered slower than the 1500ms pull
  // budget", and only the first justifies the local collector — which owns no
  // traffic at all. Serving the collector on a timeout yields a structurally
  // identical blind frame (running, but 0 requests / no lastSeen / no
  // sparkHistory), so bounded staleness beats a false zero.
  const PULLED_AGENTS_STALE_MAX_MS = 5000;
  let lastPulledAgents = null;

  async function handleAgents(res) {
    // PULL mode: when the panel runs as a separate process (panel-host, 47820),
    // the authoritative live metrics live INSIDE the relay process. So
    // first try to fetch them cross-process via the relay's internal telemetry
    // endpoint. On failure, serve the last pull while it is still young, and only
    // then fall back to this process's own collector — which keeps the UI from
    // erroring when the relay really is stopped and lets it recover the instant
    // the relay is back. (A relay restart zeroes the relay's counters; the cache
    // can then show a few seconds of pre-restart numbers, and the next successful
    // pull overwrites it.)
    //
    // frame.ready 是看板「这一帧能不能当事实说」的唯一判据（2026-10-07 报障：从出现到
    // 加载出数据那段中间态，卡面把「还没取到数」画成「什么都没跑」）。ready:false 只可能
    // 出现在两种地方：relay 活着但这一拍没答上且手里没有可续的陈旧快照；以及这个进程压根
    // 没有数据源。此时不发一份看起来像数据的空壳，看板自己盖加载态。
    // 超时这一路明确不去叫自家收集器：它不经流量，交回来的是「运行中 + 全空读数」的假帧。
    const token = relayPullToken();
    const pulled = await fetchRelayAgents(relayRoot, token);
    if (Array.isArray(pulled)) {
      lastPulledAgents = { at: Date.now(), agents: pulled };
      sendJson(res, 200, { ok: true, agents: pulled, frame: { ready: true, source: "relay" } });
      return;
    }
    if (pulled && pulled.pullTimeout === true) {
      if (lastPulledAgents && Date.now() - lastPulledAgents.at <= PULLED_AGENTS_STALE_MAX_MS) {
        sendJson(res, 200, {
          ok: true, agents: lastPulledAgents.agents, frame: { ready: true, source: "relay-stale" },
        });
        return;
      }
      sendJson(res, 200, {
        ok: true, agents: [], frame: { ready: false, reason: "relay-timeout" },
      });
      return;
    }
    if (lastPulledAgents && Date.now() - lastPulledAgents.at <= PULLED_AGENTS_STALE_MAX_MS) {
      sendJson(res, 200, {
        ok: true, agents: lastPulledAgents.agents, frame: { ready: true, source: "relay-stale" },
      });
      return;
    }
    if (!metricsCollector) {
      sendJson(res, 200, {
        ok: true, agents: [], frame: { ready: false, reason: "no-source" },
      });
      return;
    }
    try {
      const agents = await metricsCollector.getAgentsStatus();
      sendJson(res, 200, {
        ok: true, agents, frame: { ready: true, source: "panel-local" },
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      let tooLarge = false;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          if (!tooLarge) {
            tooLarge = true;
            reject(new BodyTooLargeError());
          }
          // Keep draining (and zero) further chunks so the socket does not
          // hang on unread request data; panel bodies can carry API keys.
          if (Buffer.isBuffer(c)) c.fill(0);
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (tooLarge) return;
        try {
          const str = Buffer.concat(chunks).toString("utf8");
          resolve(str ? JSON.parse(str) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on("error", reject);
    });
  }

  // Shared usage journal: appends claude session-end rows here and doubles as
  // the read source for the lazily built statsService. Same-dir appendFileSync
  // 'a' appends are safe within this single process.
  function usageJournalLazy() {
    if (!usageJournal) usageJournal = createUsageJournal({ dir: join(relayRoot, "usage") });
    return usageJournal;
  }

  // 切会话留痕写者的惰性定位点（同 usageJournalLazy 的惰性纪律）：面板一开可能
  // 就是几天，没有切换动作就不该凭空建出 logs 目录。
  function terminalSwitchLogLazy() {
    if (!terminalSwitchLogFn) {
      terminalSwitchLogFn = createTerminalSwitchLog({ file: join(relayRoot, "logs", "terminal-switch.log") });
    }
    return terminalSwitchLogFn;
  }

  // BYOK 导入服务惰性装配：storeRoot 用面板同一个数据根（store.json 所在），
  // 端点本地配置扫 homeDir 下的各端点目录；removeFn 绑定删除器，备份落数据根
  // backups/（与数据搬迁同一备份约定；面板是组合根，backupRoot 以这里为准，
  // 服务自带的默认备份目录不生效）。两个真模块由并行工人交付，动态 import
  // 让它们缺席或半成品时只拖垮这两条路由，不影响 panel.mjs 整体加载。
  async function byokImportServiceLazy() {
    if (!byokImportService) {
      const [{ createByokImportService }, { removeImportedEntries }] = await Promise.all([
        import("../store/byok-import.mjs"),
        import("../store/byok-remove.mjs"),
      ]);
      byokImportService = createByokImportService({
        storeRoot: relayRoot,
        homeDir: homedir(),
        env: base,
        removeFn: (entries, opts = {}) =>
          removeImportedEntries(entries, { ...opts, backupRoot: readBackupRoot(relayRoot) }),
      });
    }
    return byokImportService;
  }

  // Session-end journaling. The per-launch reporter POSTs cumulative
  // snapshots and a final { ended:true }; that final report is the session's
  // durable end record for the usage stats (the requests journal only covers
  // the resident relay paths, so there is no double counting). Dedupe key is
  // PID + relay token: the token distinguishes a recycled PID's new session,
  // and repeat ended reports for the same session journal exactly one row.
  // agentId 取自上报体（老 reporter 不带 → 回落 claude，行为不变）。
  const journaledSessions = new Set();
  const sessionFirstSeen = new Map();
  function journalSessionEnd(token, body) {
    const pid = Number(body?.pid);
    if (!Number.isFinite(pid) || pid <= 0) return;
    const key = `${pid}:${token}`;
    if (body.ended !== true) {
      if (!sessionFirstSeen.has(key)) sessionFirstSeen.set(key, sessionNowFn());
      return;
    }
    if (journaledSessions.has(key)) return;
    if (journaledSessions.size >= 4096) journaledSessions.clear(); // bound; ended fires once per session
    journaledSessions.add(key);
    const endTs = sessionNowFn();
    const startTs = sessionFirstSeen.get(key) ?? endTs;
    sessionFirstSeen.delete(key);
    const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "claude";
    usageJournalLazy().appendSession({
      ts: endTs,
      agentId,
      event: "end",
      startTs,
      durationMs: Math.max(0, endTs - startTs),
      prompt: Number(body.promptTokens) || 0,
      completion: Number(body.completionTokens) || 0,
      cached: Number(body.cachedTokens) || 0,
    });
  }

  async function handleSessionReport(req, res) {
    try {
      const body = await readJsonBody(req);
      const authHeader = req.headers["authorization"] || "";
      const token = authHeader.replace(/^Bearer\s+/i, "");
      if (token) {
        journalSessionEnd(token, body);
        metricsCollector?.reportSession(token, body);
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, { ok: false, error: err.message });
    }
  }

  // panel.html/panel.css/panel.js 内存缓存 + ETag/304。每请求 statSync 校验
  // mtimeMs:size，不变即复用内存 body；ETag 由 size+mtimeMs 派生；
  // Cache-Control: no-cache 强制每次 revalidate，If-None-Match 命中回 304。
  // 缓存键含 resolved 路径（测试会切 ANYSWITCH_PANEL_HTML env override，防串内容）。
  // statSync 失败不命中/不写缓存，404 JSON 语义原样保留。
  let panelHtmlCache = null; // { path, mtimeMs, size, body, etag }
  function servePanelFile(res, req, htmlPath, contentType) {
    let st = null;
    try {
      st = statSync(htmlPath);
    } catch {
      st = null; // 缺失/不可读 → 不命中不写缓存，走原 404 语义
    }
    let cached = panelHtmlCache;
    if (!(st && cached && cached.path === htmlPath
      && cached.mtimeMs === st.mtimeMs && cached.size === st.size)) {
      cached = null;
      let body;
      try {
        body = readFileSync(htmlPath, "utf8");
      } catch {
        // 404 出声：资产缺失（典型是 node_modules 里 xterm 包没装上、或打包实物路径
        // 再漂移）此前零日志，前端又只会静默降级，排障无从下手。
        logger?.warn?.(`panel asset missing, serving 404: ${htmlPath}`);
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "panel.html not found", path: htmlPath }));
      }
      if (!st) {
        // statSync 失败但读到了内容（竞态）：不写缓存、不发 ETag，原样直出。
        res.writeHead(200, { "content-type": contentType });
        return res.end(body);
      }
      cached = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, body, etag: `"${st.size}-${st.mtimeMs}"` };
      panelHtmlCache = cached;
    }
    const revalidateHeaders = { etag: cached.etag, "cache-control": "no-cache" };
    if (req?.headers?.["if-none-match"] === cached.etag) {
      res.writeHead(304, revalidateHeaders);
      return res.end();
    }
    res.writeHead(200, { "content-type": contentType, ...revalidateHeaders });
    return res.end(cached.body);
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method;

    // AUTH-1 · Host 门（封 DNS rebinding，读面写面一起盖）：环回绑定仍是网络
    // 边界，但重绑定页以自己的域名寻址到同一套接字；Host 不信即整请求拒绝，
    // 且拦在 POST 写门之前（原「环回 Origin＋敌意 Host 的 POST 放行」的写门
    // 兜底漏洞随之闭合）。一处改动同时盖住 panel 端口与 relay 端口的 /panel 前缀。
    if (!isTrustedPanelHostHeader(req?.headers?.host)) {
      logger?.warn?.(`panel host gate: rejected ${method} ${path} (Host: ${req?.headers?.host})`);
      return sendJson(res, 403, { ok: false, error: "host" });
    }

    if (method === "POST" && path.startsWith("/panel/api/") && !isTrustedPanelMutation(req)) {
      return sendJson(res, 403, { ok: false, error: "csrf" });
    }

    if (method === "POST" && path === "/panel/api/data/import-upload") {
      const id = randomUUID();
      const target = join(IMPORT_UPLOAD_DIR, `${id}-bundle.zip`);
      try {
        sweepImportUploads();
        ensureImportUploadDir();
        activeImportUploads.add(id);
        const { path: uploadedPath, size } = await readMultipartUpload(req, target);
        importUploads.set(id, { path: uploadedPath, createdAt: Date.now(), size });
        return sendJson(res, 200, { ok: true, zipPath: uploadedPath, uploadId: id });
      } catch (err) {
        // Flush the rejection before closing an unfinished request, without draining the body.
        req.pause();
        res.once("finish", () => { if (!req.complete) req.destroy(); });
        return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message }, { connection: "close" });
      } finally {
        activeImportUploads.delete(id);
      }
    }

    // The panel page is served to any loopback peer. No login box. Reads and
    // writes alike must carry a loopback Host (gate above) — loopback binding
    // plus a loopback Host header together close the browser DNS-rebinding
    // read face. Writes are gated above; GETs stay tokenless. Only the control
    // plane serves it: two byte-identical pages on two ports would put every
    // lifecycle button at the mercy of whichever process happens to answer,
    // and on the relay port that process is the relay — which cannot restart
    // itself without dying mid-request.
    if (path === "/panel" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      if (method === "HEAD") {
        res.writeHead(200, { "content-length": 0 });
        return res.end();
      }
      return servePanelFile(res, req, resolvePanelHtmlPath(), "text/html; charset=utf-8");
    }

    if (path === "/panel/assets/panel.css" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_PANEL_CSS, "text/css; charset=utf-8");
    }

    if (path === "/panel/assets/panel.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_PANEL_JS, "text/javascript; charset=utf-8");
    }

    if (path === "/panel/assets/wallpaper-theme.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_PANEL_WALLPAPER_THEME_JS, "text/javascript; charset=utf-8");
    }
    if (path === "/panel/assets/xterm.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_XTERM_JS, "text/javascript; charset=utf-8");
    }
    if (path === "/panel/assets/xterm.css" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_XTERM_CSS, "text/css; charset=utf-8");
    }
    if (path === "/panel/assets/xterm-fit.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_XTERM_FIT_JS, "text/javascript; charset=utf-8");
    }
    if (path === "/panel/assets/xterm-unicode11.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_XTERM_UNICODE11_JS, "text/javascript; charset=utf-8");
    }
    if (path === "/panel/assets/xterm-webgl.js" && (method === "GET" || method === "HEAD")) {
      if (hostKind !== "panel-host") {
        res.writeHead(302, { location: CONTROL_PLANE_PANEL_URL });
        return res.end();
      }
      return servePanelFile(res, req, REPO_XTERM_WEBGL_JS, "text/javascript; charset=utf-8");
    }

    if (path === "/panel/assets/logo.png" && (method === "GET" || method === "HEAD")) {
      let body;
      try {
        body = readFileSync(REPO_PANEL_LOGO);
      } catch {
        return sendJson(res, 404, { error: "logo.png not found" });
      }
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": body.length,
        "cache-control": "no-cache",
      });
      return res.end(method === "HEAD" ? undefined : body);
    }

    if (path === "/panel/api/app-info" && method === "GET") {
      // commit＝本地 HEAD 短哈希（进程生命周期内不变，一次查询终身复用）。先行
      // 版的版本号后缀与 worker 的复活验证都认它；无 git 身份时不带这个键。
      const commit = await getAppCommit();
      return sendJson(res, 200, commit ? { ...appInfo, commit } : appInfo);
    }
    if (path === "/panel/api/updates" && method === "GET") {
      try {
        return sendJson(res, 200, await getAppUpdateState(url.searchParams.get("refresh") === "1"));
      } catch {
        return sendJson(res, 200, { currentVersion: appInfo.version, channel: DEFAULT_UPDATE_CHANNEL, state: "error", checkedAt: new Date().toISOString(), release: null, errorCode: "update_unavailable", track: DEFAULT_UPDATE_CHANNEL, drift: null });
      }
    }
    if (path.startsWith("/panel/api/environment/latest/") && method === "GET") {
      const id = path.slice("/panel/api/environment/latest/".length);
      if (!["claude", "codex", "codex-desktop", "opencode", "pi", "kimi", "dsh", "dsh-desktop", "dsh-tui", "zcode", "qoder", "qoder-desktop-cn", "qoder-cli", "qoder-cli-cn", "grok", "claude-desktop", "kimi-desktop"].includes(id)) {
        return sendJson(res, 404, { error: "unknown_client", message: "未找到这个客户端" });
      }
      try {
        const service = await getReleaseService();
        const result = await service.getClientLatest(id, { force: url.searchParams.get("refresh") === "1" });
        const localVersion = url.searchParams.get("localVersion");
        let comparison = "unknown";
        if (result.state === "ok" && localVersion && localVersion.length <= 128) {
          const { compareVersions } = await import("../ops/version-check.mjs");
          const order = compareVersions(localVersion, result.version);
          if (order !== null) comparison = order < 0 ? "update_available" : order > 0 ? "ahead" : "current";
        }
        return sendJson(res, 200, { ...result, comparison });
      } catch {
        return sendJson(res, 200, { state: "error", version: null, url: null, source: "", errorCode: "update_unavailable", comparison: "unknown" });
      }
    }
    if (path === "/panel/api/environment/update" && method === "POST") return handleClientUpdate(req, res);
    if (path === "/panel/api/environment/updates/active" && method === "GET") return handleClientUpdatesActive(res);
    if (path.startsWith("/panel/api/environment/update/") && method === "GET") {
      return handleClientUpdateStatus(res, path.slice("/panel/api/environment/update/".length));
    }
    if (path === "/panel/api/self-update" && method === "POST") return handleSelfUpdateStart(req, res);
    if (path === "/panel/api/self-update/apply" && method === "POST") return handleSelfUpdateApply(req, res);
    if (path === "/panel/api/self-update/active" && method === "GET") return handleSelfUpdateActive(res);
    if (path === "/panel/api/self-update/last" && method === "GET") return handleSelfUpdateLast(res);
    if (path.startsWith("/panel/api/self-update/") && method === "GET") return handleSelfUpdateRunStatus(res, path.slice("/panel/api/self-update/".length));
    if (path === "/panel/api/environment" && method === "GET") {
      try {
        const service = await getEnvironmentService();
        return sendJson(res, 200, await service.getState({ force: url.searchParams.get("refresh") === "1" }));
      } catch {
        return sendJson(res, 500, { error: "environment_unavailable", message: "暂时无法检测本地环境" });
      }
    }
    if (path === "/panel/api/status" && method === "GET") return handleStatus(res);
    if (path === "/panel/api/backups" && method === "GET") {
      return sendJson(res, 200, { ok: true, ...backupRootInfo(relayRoot) });
    }
    // 备份文件列表：两族备份（pre-import/byok-import）的名称、时间、大小，新→旧。
    if (path === "/panel/api/backups/list" && method === "GET") {
      return sendJson(res, 200, { ok: true, items: listBackups(relayRoot) });
    }
    if (path === "/panel/api/relay/status" && method === "GET") return handleRelayStatus(res);
    if (path === "/panel/api/relay/start" && method === "POST") return handleRelayStart(res);
    if (path === "/panel/api/relay/stop" && method === "POST") return handleRelayStop(res);
    if (path === "/panel/api/relay/restart" && method === "POST") return handleRelayRestart(res);
    if (path === "/panel/api/panel-host/restart" && method === "POST") return handlePanelHostRestart(res);
    if (path === "/panel/api/sync-agents" && method === "POST") return handleAgentSync(res);
    if (path === "/panel/api/sync-status" && method === "GET") return handleSyncStatus(res);
    if (path === "/panel/api/agents" && method === "GET") return handleAgents(res);
    if (path === "/panel/api/model-stability" && method === "GET") return handleModelStability(res);
    if (path === "/panel/api/route-chain/runtime" && method === "GET") return handleRouteChainRuntime(res);
    if (path === "/panel/api/session/report" && method === "POST") return handleSessionReport(req, res);
    if (path === "/panel/api/terminal/default-cwd" && method === "GET") return proxyTerminal(req, res, "/terminal/default-cwd", "GET");
    if (path === "/panel/api/terminal/host/status" && method === "GET") return handleTerminalHostStatus(res);
    if (path === "/panel/api/terminal/host/start" && method === "POST") return handleTerminalHostStart(res);
    if (path === "/panel/api/terminal/host/stop" && method === "POST") return handleTerminalHostStop(req, res);
    if (path === "/panel/api/terminal/sessions" && method === "GET") return handleTerminalSessionsList(res);
    // 终端亮暗上报（match terminal 契约）：面板是亮暗的事实源，直通宿主存值
    // 并扇出 997。与 sessions POST 同款读体+错误回包形制。
    if (path === "/panel/api/terminal/theme" && method === "POST") {
      try {
        return proxyTerminal(req, res, "/terminal/theme", "POST", await readJsonBody(req));
      } catch (error) {
        return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
      }
    }
    if (path === "/panel/api/terminal/sessions" && method === "POST") {
      try {
        return proxyTerminal(req, res, "/terminal/sessions", "POST", await readJsonBody(req));
      } catch (error) {
        return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
      }
    }
    if (path === "/panel/api/terminal/agent-sessions" && method === "POST") return handleTerminalAgentSessionCreate(req, res);
    // 前端切会话留痕上报（terminal-switch.log）：与 /switch 服务端埋点同一写者。
    if (path === "/panel/api/terminal/switch-log" && method === "POST") {
      let switchLogBody;
      try {
        switchLogBody = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
      }
      return handleTerminalSwitchLogIngest(res, switchLogBody);
    }
    if (path.startsWith("/panel/api/terminal/sessions/")) {
      const suffix = path.slice("/panel/api/terminal/sessions/".length);
      const reviveMatch = suffix.match(/^([a-f0-9-]{8,64})\/revive$/i);
      if (reviveMatch && method === "POST") {
        try {
          await readJsonBody(req);
        } catch (error) {
          return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
        }
        return handleTerminalSessionRevive(req, res, reviveMatch[1]);
      }
      // 内切切换：路由体带目标会话身份，与 revive（无体、用会话自己的
      // 身份）分工；先收体再进处理器，读体失败按 400 拒。
      const switchMatch = suffix.match(/^([a-f0-9-]{8,64})\/switch$/i);
      if (switchMatch && method === "POST") {
        let switchBody;
        try {
          switchBody = await readJsonBody(req);
        } catch (error) {
          return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
        }
        return handleTerminalSessionSwitch(req, res, switchMatch[1], switchBody);
      }
      if (!/^[a-f0-9-]+(?:\/(?:input|resize|stream|restart|close))?$/i.test(suffix)) return sendJson(res, 400, { ok: false, error: "invalid_terminal_session" });
      // 裸会话 id＝读一条会话（剥回放窗后回给浏览器）；子路由（stream 等）仍直通。
      if (method === "GET" && !suffix.includes("/")) return handleTerminalSessionRead(res, suffix);
      if (method === "GET") return proxyTerminal(req, res, `/terminal/sessions/${suffix}`);
      if (method === "POST") {
        try {
          return proxyTerminal(req, res, `/terminal/sessions/${suffix}`, "POST", await readJsonBody(req));
        } catch (error) {
          return sendJson(res, error.statusCode ?? 400, { ok: false, error: error.message });
        }
      }
    }
    if (path === "/panel/api/terminal/requests" && method === "GET") return handleTerminalRequests(url, res);
    // 终端会话栏视图状态：归档/已移除分组/分组显示序/置顶清单。GET 全量 + 七个
    // 动作 POST，落点与绑定库同目录（见 terminalRailPrefs）。
    if (path === "/panel/api/terminal/rail/prefs" && method === "GET") return handleTerminalRailPrefs(res);
    for (const action of ["archive", "unarchive", "remove-group", "restore-group", "pin", "unpin", "group-order"]) {
      if (path === `/panel/api/terminal/rail/${action}` && method === "POST") {
        return handleTerminalRailArchive(req, res, action);
      }
    }
    if (path === "/panel/api/logs" && method === "GET") return handleLogsSSE(res, req);
    if (path === "/panel/api/agents-activity" && method === "GET") return handleAgentsActivitySSE(res, req);
    if (path === "/panel/api/logs/ingest" && method === "POST") return handleLogIngest(req, res);
    if (path === "/panel/api/logs/clear" && method === "POST") return handleLogClear(res);
    if (path === "/panel/api/autostart" && method === "GET") return handleAutostartStatus(res);
    if (path === "/panel/api/autostart/enable" && method === "POST") return handleAutostartEnable(res);
    if (path === "/panel/api/autostart/disable" && method === "POST") return handleAutostartDisable(res);
    if (path === "/panel/api/desktop-shortcut/create" && method === "POST") return handleDesktopShortcutCreate(res);

    if (path === "/panel/api/settings" && method === "GET") {
      try {
        const loaded = loadSettings(settingsFile, base);
        return sendJson(res, 200, {
          ok: true,
          settings: loaded.settings,
          keepAlive: loaded.keepAlive,
          sparkWindowPoints: loaded.sparkWindowPoints,
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (path === "/panel/api/settings" && method === "POST") {
      try {
        const body = await readJsonBody(req);
        const updated = saveSettings(settingsFile, body, base);
        if (metricsCollector && typeof metricsCollector.setSparkWindowPoints === "function") {
          metricsCollector.setSparkWindowPoints(updated.sparkWindowPoints);
        }
        // 关掉运行日志时把已缓冲的内容一并丢掉。不丢的话，重新打开会先涌出一批关闭
        // 之前的旧行，看着像「关掉没生效」；clear() 同时向所有打开的面板窗口广播清空
        // 帧，所以这一下不只清当前这个页面。重新开启时窗口从新日志开始，符合预期。
        if (body.loggingEnabled === false) {
          try {
            logger?.clear?.();
          } catch (err) {
            logger?.warn?.(`运行日志已关闭，但缓冲清空失败：${err.message}`);
          }
        }
        // 注入推理强度 controls what every endpoint's config is told about
        // levels, and those configs are only rewritten by a sync. Fire one so
        // the toggle takes effect immediately instead of waiting for the next
        // store change. Best-effort: the setting is already saved, and a failed
        // sync just leaves the endpoints as they were until the next one.
        if (typeof body.injectThinkingEffort === "boolean") {
          try {
            const syncResult = await spawnAgentSyncFn({ port: RELAY_PORT, logger });
            // 与启动/监视器两处同口径落盘（source "settings"），让这条路径的
            // 失败同样能上屏；落盘失败不影响设置保存的既有行为。
            try {
              writeSyncStatus(relayRoot, syncStatusFromResult(syncResult, "settings"));
            } catch (err) {
              logger?.warn?.(`sync status write failed: ${err.message}`);
            }
          } catch (err) {
            logger?.warn?.(`推理强度设置已保存，但端点重新同步失败：${err.message}`);
          }
        }
        return sendJson(res, 200, {
          ok: true,
          settings: updated.settings,
          keepAlive: updated.keepAlive,
          sparkWindowPoints: updated.sparkWindowPoints,
        });
      } catch (err) {
        return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
      }
    }

    // ── Store tab routes ───────────────────────────────────────────────
    // Write-side store management (add/rotate/test/refresh/filter/delete).
    // Business validation failures and CAS conflicts are 200s carrying
    // { ok:false, error } ("cas-conflict" for a lost compare-and-swap race)
    // so the UI can surface them inline; missing parameters are 400s.
    // Plaintext keys never appear in any response.
    if (path.startsWith("/panel/api/store/")) {
      if (!storeService) {
        storeService = createStoreService({ paths: defaultStorePaths(storePaths?.root) });
      }
      const svc = storeService;

      if (path === "/panel/api/store/state" && method === "GET") {
        try {
          return sendJson(res, 200, await svc.getState());
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      // 看板轻量端点：只下发 routingChains + 名字映射，不带全量 store payload。
      if (path === "/panel/api/store/board-state" && method === "GET") {
        try {
          return sendJson(res, 200, await svc.getBoardState());
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (method === "POST") {
        try {
          const body = await readJsonBody(req);
          const requireString = (value, field) => {
            if (typeof value !== "string" || !value.trim()) {
              const error = new Error(`${field} must be a non-empty string`);
              error.statusCode = 400;
              throw error;
            }
            return value.trim();
          };

          if (path === "/panel/api/store/add") {
            const result = await svc.addProvider({
              id: requireString(body.id, "id"),
              displayName: body.displayName,
              baseURLs: requireString(body.baseURLs, "baseURLs"),
              apiKey: requireString(body.apiKey, "apiKey"),
              ...(Array.isArray(body.modelIds) ? { modelIds: body.modelIds } : {}),
            });
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/rotate") {
            const result = await svc.rotateProvider({
              id: requireString(body.id, "id"),
              ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
              ...(typeof body.baseURLs === "string" ? { baseURLs: body.baseURLs } : {}),
            });
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/test") {
            const result = await svc.testProvider(requireString(body.id, "id"));
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/test-model") {
            const result = await svc.testModel(
              requireString(body.id, "id"),
              requireString(body.model, "model"),
            );
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/refresh") {
            const result = await svc.refreshProviders(
              typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined,
            );
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/filter") {
            if (!Array.isArray(body.modelFilter)) {
              return sendJson(res, 400, { ok: false, error: "modelFilter must be an array of model IDs" });
            }
            const result = await svc.saveFilter({
              id: requireString(body.id, "id"),
              modelFilter: body.modelFilter,
            });
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/models/add") {
            const providerId = requireString(body.providerId, "providerId");
            if (!Array.isArray(body.modelIds)) {
              return sendJson(res, 400, { ok: false, reason: "bad-request", message: "modelIds must be an array of model IDs" });
            }
            const result = await svc.addModels(providerId, body.modelIds);
            if (!result.ok) {
              const message =
                result.reason === "model-exists"
                  ? `模型已存在: ${(result.duplicates ?? []).join(", ")}`
                  : result.reason === "unknown-provider"
                    ? `Provider ${providerId} is not managed by Anyswitch`
                    : (result.error ?? result.reason);
              return sendJson(res, 400, { ok: false, reason: result.reason, message });
            }
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/models/remove") {
            const providerId = requireString(body.providerId, "providerId");
            if (!Array.isArray(body.modelIds)) {
              return sendJson(res, 400, { ok: false, reason: "bad-request", message: "modelIds must be an array of model IDs" });
            }
            const result = await svc.removeModels(providerId, body.modelIds);
            if (!result.ok) {
              const message =
                result.reason === "model-not-found"
                  ? `模型不存在: ${(result.missing ?? []).join(", ")}`
                  : result.reason === "unknown-provider"
                    ? `Provider ${providerId} is not managed by Anyswitch`
                    : (result.error ?? result.reason);
              return sendJson(res, 400, { ok: false, reason: result.reason, message });
            }
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/pool/create") {
            if (!Array.isArray(body.members)) {
              return sendJson(res, 400, { ok: false, error: "members must be an array of provider ids" });
            }
            const result = await svc.createPool({
              poolId: requireString(body.poolId, "poolId"),
              displayName: requireString(body.displayName, "displayName"),
              members: body.members,
            });
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/pool/delete") {
            const result = await svc.deletePool(requireString(body.poolId, "poolId"));
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/rename") {
            const result = await svc.renameProvider(
              requireString(body.id, "id"),
              requireString(body.displayName, "displayName"),
            );
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/pool/rename") {
            const result = await svc.renamePool(
              requireString(body.poolId, "poolId"),
              requireString(body.displayName, "displayName"),
            );
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/pool/members/update") {
            if (!Array.isArray(body.members)) {
              return sendJson(res, 400, { ok: false, error: "members must be an array of provider ids" });
            }
            const result = await svc.updatePoolMembers({
              poolId: requireString(body.poolId, "poolId"),
              members: body.members,
            });
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/reorder") {
            // 渠道拖拽重排：order 为 provider id 的排列，业务校验（排列完整性、
            // 池成员连续成块）在 service 层。
            if (!Array.isArray(body.order)) {
              return sendJson(res, 400, { ok: false, error: "order must be an array of provider ids" });
            }
            const result = await svc.reorderProviders(body.order);
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/route-chain/save") {
            // Route layer checks shape only (endpointId string, chain array);
            // per-element {node, model} validation lives in the service.
            if (typeof body.endpointId !== "string" || !body.endpointId.trim()) {
              return sendJson(res, 400, { ok: false, error: "endpointId must be a non-empty string" });
            }
            if (!Array.isArray(body.chain)) {
              return sendJson(res, 400, { ok: false, error: "chain must be an array of { node, model } entries" });
            }
            const result = await svc.saveRouteChain(body.endpointId.trim(), body.chain);
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/route-chain/enabled") {
            // 自动路由 per-endpoint 启用开关：开关状态存 store.routingChains
            // [endpointId].enabled，链路本身不动。
            if (typeof body.endpointId !== "string" || !body.endpointId.trim()) {
              return sendJson(res, 400, { ok: false, error: "endpointId must be a non-empty string" });
            }
            if (typeof body.enabled !== "boolean") {
              return sendJson(res, 400, { ok: false, error: "enabled must be a boolean" });
            }
            const result = await svc.setRouteChainEnabled(body.endpointId.trim(), body.enabled);
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/route-chain/delete") {
            if (typeof body.endpointId !== "string" || !body.endpointId.trim()) {
              return sendJson(res, 400, { ok: false, error: "endpointId must be a non-empty string" });
            }
            const result = await svc.deleteRouteChain(body.endpointId.trim());
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/virtual-model/save") {
            // Route layer checks shape only (name string, chain array, optional
            // previousName string); per-element {node, model} validation and
            // the rename rules live in the service.
            if (typeof body.name !== "string" || !body.name.trim()) {
              return sendJson(res, 400, { ok: false, error: "name must be a non-empty string" });
            }
            if (!Array.isArray(body.chain)) {
              return sendJson(res, 400, { ok: false, error: "chain must be an array of { node, model } entries" });
            }
            if (body.previousName !== undefined
              && (typeof body.previousName !== "string" || !body.previousName.trim())) {
              return sendJson(res, 400, { ok: false, error: "previousName must be a non-empty string when present" });
            }
            const result = await svc.saveVirtualModel(
              body.name.trim(),
              body.chain,
              body.previousName === undefined ? undefined : body.previousName.trim(),
            );
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/virtual-model/enabled") {
            if (typeof body.name !== "string" || !body.name.trim()) {
              return sendJson(res, 400, { ok: false, error: "name must be a non-empty string" });
            }
            if (typeof body.enabled !== "boolean") {
              return sendJson(res, 400, { ok: false, error: "enabled must be a boolean" });
            }
            const result = await svc.setVirtualModelEnabled(body.name.trim(), body.enabled);
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/virtual-model/delete") {
            if (typeof body.name !== "string" || !body.name.trim()) {
              return sendJson(res, 400, { ok: false, error: "name must be a non-empty string" });
            }
            const result = await svc.deleteVirtualModel(body.name.trim());
            return sendJson(res, 200, result);
          }
          if (path === "/panel/api/store/delete") {
            const result = await svc.deleteProvider(requireString(body.id, "id"));
            return sendJson(res, 200, result);
          }
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }
    }

    // ── Usage stats routes ───────────────────────────────────────────
    // Read-only aggregation over the on-disk usage journal; both the panel
    // and the relay process read the same files, so no cross-process pull is
    // needed. GETs carry no CSRF gate. days defaults to 7 and clamps onto
    // the supported {1, 7} windows.
    //
    // 渠道显示名解析：journal 行按不可变的渠道/号池 id 分键，统计视图的
    // id→displayName 映射在这里做（读取时解析，改名即时生效、删渠道回退裸
    // id）。池 id 可复用成员渠道 id（wire 语义 pools-before-providers 同
    // 款），同名时池的显示名赢。getBoardState 只带名字映射不带模型全量，
    // 快照 15s TTL，读失败沿用旧表。
    if (path.startsWith("/panel/api/stats/")) {
      if (!statsService) {
        statsService = createUsageStats({
          journal: usageJournalLazy(),
          channelLabel: (id) => statsChannelLabels.map.get(id) ?? null,
        });
      }
      await refreshStatsChannelLabels();
      const svc = statsService;

      // 请求日志（统计页「请求日志」子 tab）：journal 行级透传查询，不聚合。
      // range=today|7d|30d|all 映射到本地自然日闭区间（all=90 天 retention 窗，
      // 日历运算推起点防 DST）；status=ok→ok=true，其余失败档→errKind；
      // agent/provider/model 原值直传（agent="__none__" 是「未知来源」哨兵，
      // 由 journal 匹配 agentId 为 null 的行）；非法 range/status/sort/dir 一律
      // 回落默认，pageSize 只认 {20,50,100}。GET 无 CSRF 门（与 stats 一致）。
      if (path === "/panel/api/stats/logs" && method === "GET") {
        try {
          const sp = url.searchParams;
          const rangeRaw = sp.get("range");
          const range = LOG_RANGES.includes(rangeRaw) ? rangeRaw : "today";
          const nowTs = Date.now();
          const todayKey = dayKey(nowTs);
          const [yy, mm, dd] = todayKey.split("-").map(Number);
          let fromTs, toTs;
          if (range === "custom") {
            const readMinute = (name) => {
              const values = sp.getAll(name);
              if (values.length !== 1 || !/^\d+$/.test(values[0])) return NaN;
              const ts = Number(values[0]);
              return Number.isSafeInteger(ts) && ts % LOG_MINUTE_MS === 0 ? ts : NaN;
            };
            fromTs = readMinute("startTs");
            const liveEnd = sp.getAll("liveEnd");
            if (Number.isFinite(fromTs) && fromTs <= nowTs) {
              if (liveEnd.length === 1 && liveEnd[0] === "1" && !sp.has("endTs")) {
                toTs = nowTs + 1;
              } else if (liveEnd.length === 0) {
                const endTs = readMinute("endTs");
                if (endTs >= fromTs && endTs <= nowTs && endTs - fromTs <= 30 * LOG_DAY_MS) {
                  toTs = endTs + LOG_MINUTE_MS;
                }
              }
            }
            if (toTs === undefined) return sendJson(res, 400, { ok: false, error: "invalid_custom_range" });
          } else if (range === "1d") {
            fromTs = nowTs - LOG_DAY_MS;
            toTs = nowTs + 1;
          } else {
            fromTs = new Date(yy, mm - 1, dd - LOG_RANGE_BACK_DAYS[range]).getTime();
            toTs = new Date(yy, mm - 1, dd + 1).getTime();
          }
          const statusRaw = sp.get("status");
          const status = LOG_STATUSES.includes(statusRaw) ? statusRaw : "all";
          const sortRaw = sp.get("sort");
          const sortBy = sortRaw === "durationMs" ? "durationMs" : "ts";
          const dirRaw = sp.get("dir");
          const sortDir = dirRaw === "asc" ? "asc" : "desc";
          let page = Number.parseInt(sp.get("page") ?? "", 10);
          if (!Number.isFinite(page) || page < 1) page = 1;
          const pageSizeRaw = Number.parseInt(sp.get("pageSize") ?? "", 10);
          const pageSize = LOG_PAGE_SIZES.includes(pageSizeRaw) ? pageSizeRaw : 20;
          const q = (name) => {
            const v = sp.get(name);
            return v === null || v === "" ? undefined : v;
          };
          const result = usageJournalLazy().readRequestsLog({
            fromDay: dayKey(fromTs),
            toDay: dayKey(toTs - 1),
            fromTs,
            toTs,
            agentId: q("agent"),
            providerId: q("provider"),
            model: q("model"),
            ok: status === "ok" ? true : undefined,
            errKind: status !== "all" && status !== "ok" ? status : undefined,
            sortBy,
            sortDir,
            page,
            pageSize,
          });
          // 渠道显示名读取时解析（同 stats 契约：id→displayName，失败回落裸 id）；
          // modelDisplay 剥 wire 前缀（stripWirePrefix 与聚合层同一实现）。
          // journal 行是共享缓存对象，禁止原地改——映射出新对象。
          const labelChannel = (id) => statsChannelLabels.map.get(id) ?? id;
          const rows = result.rows.map((r) => ({
            ...r,
            providerLabel: labelChannel(r.providerId ?? ""),
            modelDisplay: stripWirePrefix(r.model).model,
          }));
          const facets = {
            // agents 的 label 就是 id 原值（null 保持 null，前端翻成「未知来源」）；
            // providers/models 过滤 null/空串——无哨兵语义的维度里它们不可选。
            agents: result.facets.agents.map((id) => ({ id, label: id })),
            providers: result.facets.providers
              .filter((id) => typeof id === "string" && id !== "")
              .map((id) => ({ id, label: labelChannel(id) })),
            models: result.facets.models
              .filter((raw) => typeof raw === "string" && raw !== "")
              .map((raw) => ({ raw, display: stripWirePrefix(raw).model })),
          };
          return sendJson(res, 200, {
            ok: true,
            generatedAt: nowTs,
            range,
            rows,
            total: result.total,
            page: result.page,
            pageSize: result.pageSize,
            facets,
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (path === "/panel/api/stats/state" && method === "GET") {
        try {
          const raw = url.searchParams.get("days");
          // Missing ?days= keeps the 7-day default; everything else clamps
          // onto the supported {1, 7} windows (shared clampStatDays).
          const days = clampStatDays(raw === null ? NaN : raw);
          return sendJson(res, 200, await svc.getState({ days }));
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }
    }

    // ── Sessions tab routes ────────────────────────────────────────────
    // Stateless live scan of the nine agents' on-disk session stores
    // (session-scan.mjs). A single adapter's failure degrades into
    // endpointErrors (drives the UI banner) instead of failing the whole
    // list. GETs carry no CSRF gate; POST delete is covered by the
    // dual-header mutation gate above. Path traversal defense (canonicalize
    // + per-adapter roots whitelist) lives inside session-scan's delete —
    // the router only validates the request shape.
    if (path.startsWith("/panel/api/sessions/")) {
      const svc = ensureSessionScanService();

      if (path === "/panel/api/sessions/list" && method === "GET") {
        // 响应契约：{ sessions, endpointErrors } 由 scanAll 装配，单 adapter 失败
        // 降级进 endpointErrors，路由原样透传。
        // 但这一拍不再每次都扫盘：见 createSessionsListSnapshot——TTL 内复用上次
        // 结果，过期后先返回旧值、后台补一拍，请求绝不等刷新（冷缓存那一拍除外，
        // 没有旧值可交）。扫描本身在 worker 线程里跑，不占本进程事件循环。
        // ?refresh=1 是 TTL 的逃生口：会话管理 tab 的刷新按钮用它，等真扫描落地
        // 再回新值——否则按钮在窗口内就是「返回旧数据 + toast 已刷新」的假动作。
        // ?endpoint=<agent> 是会话栏追赶的专用形：只扫该 agent 一家的存档（worker
        // 线程，与绑定捕获同一条通路），响应只带 { sessions }（该家的行）——追赶
        // 本来就是要等真扫描的强制语义，且全量十家对只显示一个 agent 的左栏纯属
        // 陪跑（全盘 2.7–9.8s vs 单家 ~1s）。扫到的行集顺手并进全量快照
        // （mergeEndpoint，行消失案形态二）：不并的话快照停在物化前，等待窗里
        // 切出再切回终端视图会拿旧快照把刚出现的行整表抹掉。未知 agent 按空表
        // 处理（scanEndpoint 的纪律：名单外降级空表，不抛错；空表不触发合并）。
        const endpointParam = url.searchParams.get("endpoint");
        if (endpointParam) {
          try {
            const sessions = uniqueSessionRows(await svc.scanAgent(endpointParam));
            sessionsListSnapshotFor(svc).mergeEndpoint(endpointParam, sessions);
            return sendJson(res, 200, { sessions });
          } catch (err) {
            return sendJson(res, 500, { ok: false, error: err.message });
          }
        }
        try {
          const snapshot = sessionsListSnapshotFor(svc);
          const forced = url.searchParams.get("refresh") === "1";
          return sendJson(res, 200, forced ? await snapshot.refresh() : await snapshot.get());
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (path === "/panel/api/sessions/messages" && method === "GET") {
        const endpoint = url.searchParams.get("endpoint");
        const file = url.searchParams.get("path");
        if (!endpoint || !file) {
          return sendJson(res, 400, { ok: false, error: "endpoint and path query params are required" });
        }
        try {
          // 正文＋目录（「对话目录」的 turns 由 session-scan 判定）在服务侧序列化成
          // 一整串：读盘、parse 与 JSON.stringify 都跑在扫描 worker 线程里，百 MB
          // 级会话的打开不再按住面板进程的事件循环；路由只把现成串直写出去。
          const body = await svc.loadMessagesResponse(endpoint, file);
          return sendJsonText(res, 200, body);
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }

      if (path === "/panel/api/sessions/delete" && method === "POST") {
        try {
          const body = await readJsonBody(req);
          if (!Array.isArray(body?.items) || body.items.length === 0
            || body.items.some((it) => typeof it?.endpoint !== "string" || !it.endpoint
              || typeof it?.file !== "string" || !it.file)) {
            return sendJson(res, 400, { ok: false, error: "items must be a non-empty array of { endpoint, file }" });
          }
          const result = await svc.deleteSessions(body.items);
          // 删掉的行就地摘出快照：用户刚删完再看列表不该还看到它，也不必为
          // 此把整份快照作废（下一拍后台刷新会与盘面对齐）。
          const goneFiles = new Set((result?.ok ?? []).map((entry) => entry?.file ?? entry));
          sessionListSnapshot?.dropRows((session) => goneFiles.has(session?.file));
          // 响应契约：逐项成败，ok/fail 是数组（不是外层布尔包装）。
          return sendJson(res, 200, {
            ok: result?.ok ?? [],
            fail: result?.fail ?? [],
          });
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }

      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    // ── Skills tab routes ──────────────────────────────────────────────
    // Deployment state is derived live from the filesystem; only repoPath
    // persists (skills.json). Conflict outcomes are 200s carrying
    // { ok:false, conflict:true, diffs } so the UI can run its confirm flow;
    // thrown errors become { ok:false, error }.
    if (path.startsWith("/panel/api/skills/")) {
      if (!skillsService) {
        // 首个真实请求先等一次可见性快照：界面要拿到按已安装过滤的端点清单
        // 才能渲染部署行（检测进程内 60s TTL，只在冷缓存这一次付费）；之后由
        // 定时刷新保持新鲜，后续请求不再等待。
        await refreshEndpointVisibility();
        ensureEndpointVisibilityFreshness();
        skillsService = skillsServiceFactory({ base, isEndpointVisible });
      }
      const svc = skillsService;

      if (path === "/panel/api/skills/state" && method === "GET") {
        try {
          return sendJson(res, 200, { ok: true, ...svc.getState() });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (method === "POST") {
        try {
          const body = await readJsonBody(req);
          const requireString = (value, field) => {
            if (typeof value !== "string" || !value.trim()) {
              const error = new Error(`${field} 不能为空`);
              error.statusCode = 400;
              throw error;
            }
            return value.trim();
          };

          if (path === "/panel/api/skills/repo") {
            const result = svc.setRepoPath(requireString(body.repoPath, "repoPath"), {
              allowEmpty: body.allowEmpty === true,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/repo/pick") {
            const result = await svc.pickFolder();
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/repo/import") {
            const result = await svc.importSkill(requireString(body.sourcePath, "sourcePath"));
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/repo/import-pick") {
            const result = await svc.importPickedSkill();
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/repo/import-pick-zip") {
            const result = await svc.importPickedZip();
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/repo/delete") {
            const result = await svc.deleteRepoSkill(requireString(body.skillName, "skillName"));
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/deploy") {
            const result = await svc.deploy({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
              force: body.force === true,
            });
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
          if (path === "/panel/api/skills/undeploy") {
            const result = await svc.undeploy({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/merge-local") {
            const result = await svc.mergeLocalSkill({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
            });
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
          if (path === "/panel/api/skills/local/delete") {
            const result = await svc.deleteLocalSkill({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/skills/resolve-conflict") {
            const direction = requireString(body.direction, "direction");
            if (direction !== "repo" && direction !== "local") {
              return sendJson(res, 400, { ok: false, error: 'direction must be "repo" or "local"' });
            }
            const result = await svc.resolveConflictSkill({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
              direction,
            });
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
          if (path === "/panel/api/skills/diff") {
            const result = await svc.diffLocalSkill({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
            });
            return sendJson(res, 200, { ok: true, diffs: result.diffs || [] });
          }
          // 逐行左右对照（异常卡「查看差异」弹窗）。与上一条同校验、不同粒度：
          // 这里连"没比"的文件（二进制 / 超限）也一并回清单，弹窗要说清哪些没比。
          if (path === "/panel/api/skills/diff/content") {
            const result = await svc.diffSkillContent({
              endpointId: requireString(body.endpointId, "endpointId"),
              skillName: requireString(body.skillName, "skillName"),
            });
            return sendJson(res, 200, { ok: true, files: result.files || [] });
          }
          if (path === "/panel/api/skills/body") {
            const result = await svc.readSkillBody(requireString(body.relPath, "relPath"));
            return sendJson(res, 200, { ok: true, ...result });
          }
          // 正文保存：只收正文，frontmatter 由服务端按盘上前缀原样拼回。
          // baseHash 是读取时下发的乐观锁令牌，不一致回 409（skills_body_conflict）。
          if (path === "/panel/api/skills/body/save") {
            const result = await svc.writeSkillBody({
              relPath: requireString(body.relPath, "relPath"),
              baseHash: requireString(body.baseHash, "baseHash"),
              body: body.body,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
        } catch (err) {
          // err.code 是服务端给的机读信号（如 skills_repo_empty），随响应透出供前端分支
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
        }
      }
    }

    // ── Prompts tab routes ─────────────────────────────────────────────
    // Every mutation POST persists via the data plane, then immediately
    // re-syncs all nine endpoint instruction files. Sync failures land in
    // the `sync` snapshot (GET state) and never fail the mutation itself;
    // thrown validation errors become { ok:false, error }.
    if (path.startsWith("/panel/api/prompts/")) {
      if (!promptsService) {
        // 与 skills 同款：先等一次可见性快照再建服务，注入行/全部注入的分母
        // 天然只剩已安装的 Agent；syncAll 对未安装的按空预设集清理（见 facade）。
        await refreshEndpointVisibility();
        ensureEndpointVisibilityFreshness();
        promptsService = promptsServiceFactory({ base, isEndpointVisible });
      }
      const svc = promptsService;

      if (path === "/panel/api/prompts/state" && method === "GET") {
        try {
          return sendJson(res, 200, { ok: true, ...svc.getState() });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }

      if (method === "POST") {
        try {
          const body = await readJsonBody(req);
          const requireString = (value, field) => {
            if (typeof value !== "string" || !value.trim()) {
              const error = new Error(`${field} 不能为空`);
              error.statusCode = 400;
              throw error;
            }
            return value.trim();
          };
          const requireBoolean = (value, field) => {
            if (typeof value !== "boolean") {
              const error = new Error(`${field} 必须是布尔值`);
              error.statusCode = 400;
              throw error;
            }
            return value;
          };
          // tag is optional; content may be empty but must be a string.
          const requireContent = (value) => {
            if (typeof value !== "string") {
              const error = new Error("content 必须是字符串");
              error.statusCode = 400;
              throw error;
            }
            return value;
          };

          if (path === "/panel/api/prompts/master") {
            const result = svc.setMaster(requireBoolean(body.enabled, "enabled"));
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/preset/create") {
            const result = svc.createPreset({
              title: requireString(body.title, "title"),
              tag: body.tag ?? "",
              content: requireContent(body.content),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/preset/update") {
            const result = svc.updatePreset({
              id: requireString(body.id, "id"),
              title: requireString(body.title, "title"),
              tag: body.tag ?? "",
              content: requireContent(body.content),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/preset/delete") {
            const result = svc.deletePreset(requireString(body.id, "id"));
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/preset/reorder") {
            // 预设拖拽重排：order 为预设 id 的完整排列，业务校验在数据层。
            if (!Array.isArray(body.order)) {
              const error = new Error("order 必须是预设 id 数组");
              error.statusCode = 400;
              throw error;
            }
            const result = svc.reorderPresets(body.order);
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/preset/enable") {
            const result = svc.setPresetEnabled({
              id: requireString(body.id, "id"),
              enabled: requireBoolean(body.enabled, "enabled"),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (path === "/panel/api/prompts/override") {
            const result = svc.setOverride({
              endpointId: requireString(body.endpointId, "endpointId"),
              presetId: requireString(body.presetId, "presetId"),
              off: requireBoolean(body.off, "off"),
            });
            return sendJson(res, 200, { ok: true, ...result });
          }
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }
    }

    // ── 备份位置与备份文件（高级选项 tab 的「配置备份」卡）────────────────
    // 位置只做三件事：选目录、换目录（连历史备份一起迁移）、恢复默认；「打开文件夹」
    // 只认当前备份根，不接受界面传路径，避免变成任意目录打开的口子。备份文件的
    // 删除与恢复同样只认锚定匹配的名字，恢复走数据面的整份快照写回。业务失败
    // 一律 200 + { ok:false, error }，与数据搬迁同一口径。
    if (path.startsWith("/panel/api/backups/") && method === "POST") {
      try {
        const body = await readJsonBody(req);

        if (path === "/panel/api/backups/pick") {
          const picked = await pickFolderFn({ base, title: "选择备份位置" });
          return sendJson(res, 200, { ok: true, ...picked });
        }
        if (path === "/panel/api/backups/set") {
          const target = typeof body.path === "string" ? body.path.trim() : "";
          if (!target) return sendJson(res, 400, { ok: false, error: "path 不能为空" });
          const result = applyBackupRoot({ root: relayRoot, target });
          return sendJson(res, 200, result.ok ? result : { ok: false, error: result.error });
        }
        if (path === "/panel/api/backups/reset") {
          const result = applyBackupRoot({ root: relayRoot, target: null });
          return sendJson(res, 200, result.ok ? result : { ok: false, error: result.error });
        }
        if (path === "/panel/api/backups/open") {
          const dir = readBackupRoot(relayRoot);
          mkdirSync(dir, { recursive: true });
          // 不能带 windowsHide：explorer 的文件夹窗口继承 SW_HIDE，开出来是隐形的。
          spawnExplorerFn("explorer.exe", [dir], { detached: true, stdio: "ignore" }).unref();
          return sendJson(res, 200, { ok: true });
        }
        if (path === "/panel/api/backups/delete") {
          const result = deleteBackup(relayRoot, body.name);
          return sendJson(res, 200, result.ok ? { ok: true } : { ok: false, error: result.error });
        }
        // 备份恢复（配置回滚）：只认 pre-import 整份快照，写回前服务端先对当前
        // 状态留一份安全备份（数据面见 data-bundle.mjs restoreBackup）。
        if (path === "/panel/api/backups/restore") {
          if (!dataBundleService) dataBundleService = createDataBundleService({ base });
          const result = await dataBundleService.restoreBackup({ name: body.name });
          return sendJson(res, 200, result.ok
            ? { ok: true, safetyName: result.safetyName }
            : { ok: false, error: result.error });
        }
        return sendJson(res, 404, { ok: false, error: "not found" });
      } catch (err) {
        return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
      }
    }

    // ── 数据搬迁（高级选项 tab 的导出 / 导入）──────────────────────────
    // 导出与导入都只把「路径」过 API：文件本体由后端在磁盘上读写，所以包体积
    // 与面板那条 1 MiB 请求体上限无关。导入分两步：preview 回摘要与一次性票据，
    // apply 只认这张票据，路径不由界面传入。业务失败一律 200 + { ok:false, error }。
    if (path.startsWith("/panel/api/data/")) {
      if (!dataBundleService) dataBundleService = createDataBundleService({ base });
      const svc = dataBundleService;

      if (method === "POST") {
        try {
          const body = await readJsonBody(req);
          const requireString = (value, field) => {
            if (typeof value !== "string" || !value.trim()) {
              const error = new Error(`${field} 不能为空`);
              error.statusCode = 400;
              throw error;
            }
            return value.trim();
          };

          if (path === "/panel/api/data/export-pick" || path === "/panel/api/data/import-pick") {
            const exporting = path.endsWith("/export-pick");
            const picked = exporting
              ? await pickFolderFn({ base, title: "选择导出包的保存位置" })
              : await pickFileFn({ base, title: "选择要导入的 anyswitch 导出包" });
            if (picked.cancelled) return sendJson(res, 200, { ok: true, cancelled: true });
            if (!exporting) {
              pickedImportSourcePaths.add(importUploadPathKey(picked.path));
              if (body?.pickOnly === true && /\.zip$/i.test(picked.path)) pickedImportPaths.set(picked.path, Date.now());
            }
            // pickOnly：只选路径不执行。系统选择器悬停期间前端不亮进行时文案——
            // 那是用户在选择，不是服务端在干活；执行走 /export 与 /import-preview，
            // 进行时文案随执行请求亮起。
            if (body?.pickOnly === true) return sendJson(res, 200, { ok: true, cancelled: false, pickedPath: picked.path });
            const result = exporting
              ? await svc.exportBundle({ targetDir: picked.path, favorites: Array.isArray(body.favorites) ? body.favorites : [] })
              : await svc.previewBundle(picked.path);
            return sendJson(res, 200, { ok: result.ok !== false, pickedPath: picked.path, ...result });
          }
          if (path === "/panel/api/data/export") {
            const result = await svc.exportBundle({ targetDir: requireString(body.targetDir, "targetDir"), favorites: Array.isArray(body.favorites) ? body.favorites : [] });
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }

          if (path === "/panel/api/data/import-upload-cleanup") {
            cleanupImportUpload(typeof body.uploadId === "string" ? body.uploadId : "");
            return sendJson(res, 200, { ok: true });
          }
          if (path === "/panel/api/data/import-release") {
            svc.releaseTicket(body.token);
            return sendJson(res, 200, { ok: true });
          }
          if (path === "/panel/api/data/import-preview") {
            const zipPath = requireString(body.zipPath, "zipPath");
            const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
            const upload = uploadId ? importUploads.get(uploadId) : null;
            const pickedAt = pickedImportPaths.get(zipPath);
            if (upload && Date.now() - upload.createdAt > 60 * 60 * 1000) { cleanupImportUpload(uploadId); return sendJson(res, 400, { ok: false, error: "invalid import source" }); }
            if (pickedAt && Date.now() - pickedAt > 60 * 60 * 1000) { pickedImportPaths.delete(zipPath); return sendJson(res, 400, { ok: false, error: "invalid import source" }); }
            if (!(upload && upload.path === zipPath) && !pickedAt) return sendJson(res, 400, { ok: false, error: "invalid import source" });
            sweepImportUploads();
            if (pickedAt) pickedImportPaths.delete(zipPath);
            const result = await svc.previewBundle(zipPath);
            return sendJson(res, 200, { ok: result.ok !== false, uploadId: upload ? uploadId : null, ...result });
          }
          if (path === "/panel/api/data/import-apply") {
            let result;
            try { result = await svc.applyBundle({
              token: requireString(body.token, "token"),
              skillsMode: typeof body.skillsMode === "string" ? body.skillsMode : undefined,
              skillsTarget: typeof body.skillsTarget === "string" ? body.skillsTarget.trim() : undefined,
            }); } finally { cleanupImportUpload(typeof body.uploadId === "string" ? body.uploadId : ""); }
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }
    }

    // ── BYOK 渠道导入（扫端点本地手配渠道 → 勾选入库 → 默认删本地原始条目）──
    // 与数据搬迁同一惯例：业务失败一律 200 + { ok:false, error }（ticket-expired、
    // unknown-selection 都是可用信息，不是异常）；校验错抛 statusCode 按码落地。
    // scan 无 body；响应形状由服务保证（entries 不含明文 key）。票据只活在内存，
    // 面板宿主退出时经 dropByokImportTickets 丢掉。
    if (path.startsWith("/panel/api/byok-import/")) {
      if (method === "POST") {
        try {
          if (path === "/panel/api/byok-import/scan") {
            const svc = await byokImportServiceLazy();
            const result = await svc.scanLocalConfigs();
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
          if (path === "/panel/api/byok-import/apply") {
            // readJsonBody 必须在第一个 await 之前挂上 data/end 监听：客户端的
            // 请求体可能随微任务立刻到达，先 await 装配服务会永久丢 body。
            const bodyPromise = readJsonBody(req);
            const svc = await byokImportServiceLazy();
            const body = await bodyPromise;
            const requireString = (value, field) => {
              if (typeof value !== "string" || !value.trim()) {
                const error = new Error(`${field} 不能为空`);
                error.statusCode = 400;
                throw error;
              }
              return value.trim();
            };
            if (!Array.isArray(body.keys) || body.keys.some((k) => typeof k !== "string" || !k.trim())) {
              const error = new Error("keys 必须是非空字符串数组");
              error.statusCode = 400;
              throw error;
            }
            if (typeof body.deleteLocal !== "boolean") {
              const error = new Error("deleteLocal 必须是布尔值");
              error.statusCode = 400;
              throw error;
            }
            const result = await svc.applyImport({
              ticket: requireString(body.ticket, "ticket"),
              keys: body.keys.map((k) => k.trim()),
              deleteLocal: body.deleteLocal,
            });
            return sendJson(res, 200, { ok: result.ok !== false, ...result });
          }
        } catch (err) {
          return sendJson(res, err.statusCode ?? 500, { ok: false, error: err.message });
        }
      }
    }

    sendJson(res, 404, { error: "not found" });
  }

  return {
    handle,
    // 启动预热（panel-host 启动时调一次）：环境检测与会话快照的首扫从「第一个用户
    // 请求」挪到「进程启动」——新建终端菜单的 Agent 清单与左栏历史因此不再吃冷扫。
    // 两者都 fire-and-forget：预热只是把冷路径提前，失败静默，首个请求照旧走懒加载。
    prewarmColdScans() {
      getEnvironmentService().then((svc) => svc.getState()).catch(() => {});
      try {
        sessionsListSnapshotFor(ensureSessionScanService()).refresh().catch(() => {});
      } catch { /* 扫描承载不可用：与懒加载同败法 */ }
    },
    // 预设注入面的启动回填（panel-host 启动时调一次）：注入文件唯一的写入
    // 触发面原本是面板预设变更——写入面代码合入到首次预设变更之间的窗口
    // 里，已装端点的注入文件不会被补写（预设没进 Agent 上下文症状的 anys
    // 侧根因）。这里把回填提前到进程启动：先等一次可见性快照，检测正常时
    // 做一次显式 resync；检测失败（快照 null）跳过落盘，检测恢复后 60s 内
    // 由 null→Set 翻转的变更钩子自动补上（无永久漏回填）。fire-and-forget、
    // 失败静默；仅首调做显式回填，后续调用只刷新可见性。直接建路由器的测
    // 试不调即不触发（与 prewarmColdScans 同测试纪律）。
    prewarmPromptsBackfill() {
      return (async () => {
        await refreshEndpointVisibility();
        promptsService ??= createPromptsPanelService({ base, isEndpointVisible });
        ensureEndpointVisibilityFreshness();
        if (!promptsPrewarmed) {
          promptsPrewarmed = true;
          if (endpointVisibility !== null) {
            try { promptsService.resync(); } catch { /* 静默：预设变更路径照旧兜底 */ }
          }
        }
      })().catch(() => {});
    },
    // 技能面的启动补齐（panel-host 启动时调一次，与 prewarmPromptsBackfill 同
    // 接线纪律）：junction 唯一的写入触发面原本是面板上的部署/解除——新的区域
    // 版数据根出现、或装上但从未部署过的 Agent，都要等用户手点一次才有技能，
    // Qoder CN 读不到注入技能的 anys 侧根因即此。这里把补齐提前到进程启动：
    // 先等一次可见性快照，检测正常时做一次显式 catchUp；检测失败（快照 null）
    // 跳过整次调用——自动路径不给未确认在装的端点造目录——恢复后由 null→Set
    // 翻转的变更钩子自动补上。fire-and-forget、失败静默；仅首调做显式补齐，
    // 后续调用只刷新可见性。注入 mock 服务的测试原样保留、只谈触发次数。
    prewarmSkillsBackfill() {
      return (async () => {
        await refreshEndpointVisibility();
        skillsService ??= createSkillsService({ base, isEndpointVisible });
        ensureEndpointVisibilityFreshness();
        if (!skillsPrewarmed) {
          skillsPrewarmed = true;
          if (endpointVisibility !== null) {
            // 异步补齐不阻塞启动：同步抛与异步 reject 都静默（面板部署路径照旧兜底）
            try { Promise.resolve(skillsService.catchUp?.()).catch(() => {}); } catch { /* 同上 */ }
          }
        }
      })().catch(() => {});
    },
    // 面板宿主退出时调用：把导入预览留在 %TEMP% 的暂存目录、以及票据内存里的
    // 明文密钥副本一并丢掉。没被调用过时，弃用票据靠新建票据时的过期清扫兜底。
    // BYOK 导入票据同样攥着明文 key 内存副本，随同一退出钩子丢掉（panel-host
    // 只调 dropDataBundleTickets，所以这里一并带上；单独清理走下面的方法）。
    dropDataBundleTickets() {
      try {
        dataBundleService?.dropAllTickets?.();
      } catch (err) {
        logger?.warn?.(`导入暂存清理失败：${err.message}`);
      }
      this.dropByokImportTickets();
    },
    // BYOK 导入票据清理：服务还没建起来时静默跳过（不能为了清理而把服务建起来），
    // 清理失败也不能卡住退出路径。
    dropByokImportTickets() {
      try {
        byokImportService?.dropTickets?.();
      } catch (err) {
        logger?.warn?.(`BYOK 导入票据清理失败：${err.message}`);
      }
    },
  };
}
