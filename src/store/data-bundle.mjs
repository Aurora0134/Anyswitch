// 数据搬迁包：把这台机器上「人写出来的配置」打成一个 zip，在另一台机器整体恢复。
//
// 包里放：store.json（渠道 / 号池 / 路由链——三者互相引用，只能整块走）、
// relay 设置、提示词预设、Skills 主仓库目录树，以及全部凭据的明文。
// 包里不放：model-stability、metrics 快照、各 *-sidecar（运行时自己长回来）、
// usage 日志（换机后统计从当天重新开始）、thinking-efforts 库（由仓库基线文件承载）。
//
// 导入语义是整体覆盖，覆盖前先把当前这几份写进 backups/pre-import-<ts>/，
// 备份号回显给界面。任何校验不通过就整包拒绝，一个字节都不落。
//
// 恢复（restoreBackup）是导入的逆操作：读 pre-import 备份的 manifest，先对
// 当前状态再造一份同型安全备份，再按 saved[] 写回。预检不过同样整单拒绝。
//
// 明文密钥只为「本机 → 本机」这一跳服务：包一旦离开这台机器就是敏感文件，
// 界面必须提示导入完成后删除。DPAPI 密文不在包里——CurrentUser 作用域绑本机
// 本账户，换机器解不开，带上只是自欺。
//
// 打包解包用系统自带 bsdtar（Win10 1803+ 的 C:\Windows\System32\tar.exe），与
// Skills 的 zip 导入同源。tarPath / spawnFn / protect / unprotect 全部可注入，
// 测试不起真进程、也不碰真 DPAPI。

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "./atomic-write.mjs";
import { protect as defaultProtect, unprotect as defaultUnprotect } from "../ops/dpapi.mjs";
import { loadSkillsConfig, saveSkillsConfig, skillsConfigPath } from "../agents/agent-skills.mjs";
import { loadStore, resolveCredentialPath, storePaths, writeStore } from "./store-io.mjs";
import { validateCredentialRef } from "./credential-ref.mjs";
import { defaultSettingsPath, relayDataRoot } from "../relay/relay-settings.mjs";
import { promptsPath } from "../agents/agent-prompts.mjs";
import { validateStore } from "./store-schema.mjs";
import { readBackupRoot } from "../ops/backup-location.mjs";

export const BUNDLE_FORMAT = 1;
export const EXPORT_PREFIX = "anyswitch-export";
export const MANIFEST_NAME = "manifest.json";
export const CREDENTIALS_NAME = "credentials.json";
export const SKILLS_DIR_NAME = "skills";
export const DEFAULT_TAR = "C:\\Windows\\System32\\tar.exe";
// 预览与落定是两次请求；票据只认这里登记过的目录，路径不接受界面传入，
// 免得把临时目录名当参数用、开出任意目录读取的口子。
export const TICKET_TTL_MS = 15 * 60 * 1000;

const CONFIG_FILES = ["store.json", "settings.json", "prompts.json", "skills.json"];
// 恢复只认 pre-import 整份快照（byok-import 是按端点的部分文件，无回滚语义）；
// saved[] 只可能装着这几种条目，清单里出现别的名字即不可信，整单拒绝。
// 序号后缀（-2/-3…）是同秒撞名时写入侧另起的新名（见 writePreImportBackup），
// 与裸时间戳名同权，同样可恢复。
const RESTORE_NAME_RE = /^pre-import-\d{8}-\d{6}(-\d+)?$/;
const RESTORE_SAVED_ENTRIES = new Set([...CONFIG_FILES, "credentials/"]);
// Skills 主仓库本身就是个 git 仓库：.git 既不是「人写的配置」，git 对象又是只读
// 文件，回拷到已有目录会撞 Access denied。打包与落盘两端都按名字整段跳过。
const SKIP_NAMES = new Set([".git"]);

function notSkipped(src) {
  return !src.split(/[\\/]/).some((part) => SKIP_NAMES.has(part));
}

// dereference：Skills 仓库里可能有符号链接（如 skill 内指回自己 demos 目录的
// workbench 链接）。Windows 上创建符号链接要特权，原样复制直接 EPERM；zip 包
// 也装不下链接语义。复制链接目标的真实内容，导出包与导入落盘都是实体文件。
function copyTree(src, dest) {
  cpSync(src, dest, { recursive: true, dereference: true, filter: notSkipped });
}

function stamp(now) {
  const d = new Date(now);
  const n = (v, w = 2) => String(v).padStart(w, "0");
  return `${d.getFullYear()}${n(d.getMonth() + 1)}${n(d.getDate())}-${n(d.getHours())}${n(d.getMinutes())}${n(d.getSeconds())}`;
}

export function exportFileName(now = Date.now()) {
  return `${EXPORT_PREFIX}-${stamp(now)}.zip`;
}

function readTextIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

// 把暂存目录里的明文密钥读进内存并从盘上摘掉，返回 entries（包里没这个文件返回
// null，区别于"有文件但零条密钥"）。删除失败时照样把 entries 交回去：宁可Temp里
// 多留一份，也不能把用户要导入的密钥弄丢——那份会在落定后随暂存一起清。
function liftCredentialsOut(dir) {
  const file = join(dir, CREDENTIALS_NAME);
  const text = readTextIfExists(file);
  if (text === null) return null;
  let entries;
  try {
    entries = JSON.parse(text)?.entries;
  } catch {
    entries = null;
  }
  if (!Array.isArray(entries)) return null;
  rmSafe(file);
  return entries;
}

function countPresets(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed?.presets) ? parsed.presets.length : 0;
  } catch {
    return 0;
  }
}

function topLevelDirs(dir) {
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP_NAMES.has(e.name))
    .map((e) => e.name).sort();
}

// 压缩包内条目必须落在解包目录之内：绝对路径、盘符、.. 一律拒。bsdtar 自己
// 也会剥掉这些前缀，但包是用户从网上拿来的，不能把安全性寄托在解压器默认值上。
export function assertSafeEntries(lines) {
  for (const raw of lines) {
    const entry = raw.replace(/^\.\//, "").replace(/\/$/, "");
    if (!entry) continue;
    const norm = entry.split("/").join("\\").toLowerCase();
    if (norm === ".." || norm.startsWith("..\\") || norm.includes("\\..\\") || /^[a-z]:\\/.test(norm) || norm.startsWith("\\\\")) {
      return { ok: false, error: `压缩包里有不安全的条目路径：${entry}` };
    }
  }
  return { ok: true };
}

function runTar(tarPath, args, { spawnFn, timeoutMs = 120000 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!existsSync(tarPath)) {
      rejectPromise(new Error(`无法打包：未找到 ${tarPath}（Windows 10 1803+ 自带 bsdtar）`));
      return;
    }
    let child;
    try {
      child = spawnFn(tarPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => (stdout += c));
    child.stderr?.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      // timedOut 标记给调用方区分失败类型：超时与打包本身失败的收口文案不同。
      const error = new Error(`打包或解包超过 ${timeoutMs}ms 未结束`);
      error.timedOut = true;
      rejectPromise(error);
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); rejectPromise(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise({ stdout, stderr });
      else rejectPromise(new Error(`bsdtar 退出码 ${code}：${stderr.trim() || stdout.trim() || "无输出"}`));
    });
  });
}

export function createDataBundleService({
  base = process.env,
  root = relayDataRoot(base),
  paths = storePaths(root),
  settingsPath = defaultSettingsPath(base),
  promptsJsonPath = promptsPath(base),
  // Skills 仓库指向在每次导出/预览/落定时现读，不在建服务时缓存：面板服务是惰性
  // 单例，用户可能在两次操作之间改过仓库位置，读到旧值会把 skills 落去错地方。
  skillsConfigFn = () => loadSkillsConfig({ base }),
  // 备份位置每次落定时现读：用户可能刚在设置里换过目录，缓存旧值会把备份
  // 写回旧位置，界面上却显示新路径。
  backupRootFn = () => readBackupRoot(paths.root),
  homeDir = homedir(),
  tarPath = DEFAULT_TAR,
  spawnFn = spawn,
  protect = defaultProtect,
  unprotect = defaultUnprotect,
  now = () => Date.now(),
  ticketScheduleFn = (fn, ms) => setTimeout(fn, ms),
  ticketCancelFn = (timer) => clearTimeout(timer),
  timeoutMs = 120000,
} = {}) {
  const tickets = new Map();
  let ticketSequence = 0;
  sweepStaleStaging(now);

  // 上一次进程被杀时留下的暂存目录，这一次的票据表里已经没有指针了；建服务时按
  // 有效期扫一遍。只看自己的前缀、只删超过 TTL 的——正在被别的预览用的目录 mtime
  // 是新的，动不到；清不动也不该影响任何一次导出导入。
  function sweepStaleStaging(nowFn) {
    try {
      const cutoff = nowFn() - TICKET_TTL_MS;
      for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith("anyswitch-import-") && !name.startsWith("anyswitch-export-")) continue;
        const abs = join(tmpdir(), name);
        try {
          if (statSync(abs).mtimeMs > cutoff) continue;
        } catch {
          continue;
        }
        rmSafe(abs);
      }
    } catch { /* 暂存清理是顺带的事 */ }
  }

  function newStaging(reason) {
    return mkdtempSync(join(tmpdir(), `anyswitch-${reason}-`));
  }

  function clearTicketTimer(ticket) {
    if (ticket.timer === null || ticket.timer === undefined) return;
    try { ticketCancelFn(ticket.timer); } catch { /* 清理不可依赖注入调度器成功 */ }
    ticket.timer = null;
  }

  function clearTicketCredentials(ticket) {
    if (Array.isArray(ticket.credentialEntries)) {
      for (const entry of ticket.credentialEntries) {
        if (entry && typeof entry === "object") entry.plaintextBase64 = "";
      }
      ticket.credentialEntries.length = 0;
    }
    ticket.credentialEntries = null;
  }

  function clearTicket(ticket) {
    clearTicketTimer(ticket);
    clearTicketCredentials(ticket);
    rmSafe(ticket.dir);
  }

  function discardTicket(token, ticket) {
    if (tickets.get(token) === ticket) tickets.delete(token);
    clearTicket(ticket);
  }

  function scheduleTicketExpiry(token, ticket) {
    const delay = Math.max(1, ticket.expiresAt - now() + 1);
    try {
      ticket.timer = ticketScheduleFn(() => {
        if (tickets.get(token) !== ticket) return;
        try {
          if (now() <= ticket.expiresAt) {
            scheduleTicketExpiry(token, ticket);
            return;
          }
          discardTicket(token, ticket);
        } catch {
          // A callback cannot report to the preview request that created the ticket;
          // if a reschedule fails, revoke it here instead of leaking its memory copy.
          discardTicket(token, ticket);
        }
      }, delay);
      ticket.timer?.unref?.();
    } catch (error) {
      discardTicket(token, ticket);
      throw error;
    }
  }

  function issueTicket(dir, summary, credentialEntries, favorites) {
    sweepExpiredTickets();
    const issuedAt = now();
    const token = `t${++ticketSequence}-${issuedAt.toString(36)}`;
    const ticket = { dir, summary, credentialEntries, favorites, expiresAt: issuedAt + TICKET_TTL_MS, timer: null };
    tickets.set(token, ticket);
    try {
      scheduleTicketExpiry(token, ticket);
      return token;
    } catch (error) {
      // Fail closed even if scheduling is replaced with a throwing test or host adapter.
      discardTicket(token, ticket);
      const failure = new Error("Unable to schedule import ticket expiry", { cause: error });
      failure.ticketScheduleFailure = true;
      throw failure;
    }
  }

  // 主动撤销只负责 Map 仍拥有的票据。applyBundle 的 takeTicket 会先摘走票据并
  // 取消定时器，之后的 release 不会触碰 apply 正在使用的目录或凭据。
  function releaseTicket(token) {
    const key = String(token ?? "");
    const ticket = tickets.get(key);
    if (!ticket) return;
    tickets.delete(key);
    clearTicket(ticket);
  }

  // 有效期仍由 takeTicket 与既有懒清扫判定；此处清扫同时撤销调度并抹掉密钥副本。
  function sweepExpiredTickets() {
    const cutoff = now();
    for (const [token, ticket] of [...tickets]) {
      if (cutoff <= ticket.expiresAt) continue;
      tickets.delete(token);
      clearTicket(ticket);
    }
  }

  function takeTicket(token) {
    const key = String(token ?? "");
    const ticket = tickets.get(key);
    if (!ticket) return { ok: false, error: "导入确认已过期或无效，请重新选择导出包" };
    tickets.delete(key);
    clearTicketTimer(ticket);
    if (now() > ticket.expiresAt || !existsSync(ticket.dir)) {
      clearTicket(ticket);
      return { ok: false, error: "导入确认已过期，请重新选择导出包" };
    }
    return { ok: true, ticket };
  }

  // ── 导出 ─────────────────────────────────────────────────
  async function exportBundle({ targetDir, favorites = [] }) {
    if (!targetDir || !existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      return { ok: false, error: "导出目录不存在，请重新选择" };
    }
    // 明文密钥包绝不能落在 app/ 里：那是 git 工作树，而 .gitignore 只挡 *.dpapi。
    const appDir = resolve(paths.appDir).toLowerCase();
    const target = resolve(targetDir).toLowerCase();
    if (target === appDir || target.startsWith(appDir + "\\")) {
      return { ok: false, error: "导出位置不能在应用安装目录内，那里是代码仓库，含明文密钥的包会被误提交" };
    }

    const loaded = loadStore(paths);
    if (!loaded.ok) {
      return { ok: false, error: `当前渠道配置读不出来（${loaded.reason}），已停止导出` };
    }
    const store = loaded.store;

    const staging = newStaging("export");
    const zipPath = join(target, exportFileName(now()));
    // zip 落在用户自选的目录里：同名文件打包前就在，那是用户自己的文件，
    // 失败清理只能清这次自己产出的半截包，动不到它。
    const zipExistedBefore = existsSync(zipPath);
    try {
      writeFileSync(join(staging, "store.json"), loaded.text, "utf8");
      const settingsText = readTextIfExists(settingsPath);
      if (settingsText !== null) writeFileSync(join(staging, "settings.json"), settingsText, "utf8");
      const promptsText = readTextIfExists(promptsJsonPath);
      if (promptsText !== null) writeFileSync(join(staging, "prompts.json"), promptsText, "utf8");
      const skillsJsonText = readTextIfExists(skillsConfigPath(base));
      if (skillsJsonText !== null) writeFileSync(join(staging, "skills.json"), skillsJsonText, "utf8");
      const favoritePaths = Array.isArray(favorites) ? favorites.filter((value) => typeof value === "string") : [];
      writeFileSync(join(staging, "favorites.json"), JSON.stringify(favoritePaths, null, 2) + "\n", "utf8");

      const skillsSource = skillsConfigFn()?.repoPath || null;
      const skillDirs = topLevelDirs(skillsSource);
      if (skillDirs.length) {
        copyTree(skillsSource, join(staging, SKILLS_DIR_NAME));
      }

      const credentials = [];
      const skippedCredentials = [];
      for (const [providerId, provider] of Object.entries(store.providers)) {
        const credentialFile = provider?.credentialFile;
        if (typeof credentialFile !== "string" || !credentialFile) continue;
        const cipherPath = join(paths.credentialsDir, credentialFile);
        if (!existsSync(cipherPath)) { skippedCredentials.push({ providerId, reason: "本机没有该渠道的密钥文件" }); continue; }
        let ciphertext = null;
        try {
          ciphertext = readFileSync(cipherPath);
          const plaintext = await unprotect(ciphertext, providerId);
          credentials.push({ providerId, credentialFile, plaintextBase64: Buffer.from(plaintext).toString("base64") });
        } catch {
          skippedCredentials.push({ providerId, reason: "本机解不开该密钥" });
        } finally {
          ciphertext?.fill?.(0);
        }
      }
      writeFileSync(join(staging, CREDENTIALS_NAME), JSON.stringify({ entries: credentials }, null, 2) + "\n", "utf8");

      const manifest = {
        format: BUNDLE_FORMAT,
        storeVersion: store.version,
        createdAt: new Date(now()).toISOString(),
        source: { computerName: hostnameSafe(), repoPathOfSkills: skillsSource },
        includes: {
          store: true,
          settings: settingsText !== null,
          prompts: promptsText !== null,
          skills: skillDirs.length > 0,
        },
        counts: {
          providers: Object.keys(store.providers).length,
          pools: Object.keys(store.pools ?? {}).length,
          routingChains: Object.keys(store.routingChains ?? {}).length,
          presets: promptsText === null ? 0 : countPresets(promptsText),
          skillDirs: skillDirs.length,
          credentials: credentials.length,
          credentialsSkipped: skippedCredentials.length,
        },
        skippedCredentials,
        notice: "本包含明文 API 密钥。导入完成后请删除此文件。",
      };
      writeFileSync(join(staging, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n", "utf8");

      await runTar(tarPath, ["--format=zip", "-cf", zipPath, "-C", staging, "."], { spawnFn, timeoutMs });
      return { ok: true, path: zipPath, sizeBytes: statSync(zipPath).size, counts: manifest.counts, skippedCredentials: manifest.skippedCredentials };
    } catch (error) {
      if (!zipExistedBefore) rmSafe(zipPath);
      if (error?.timedOut) {
        return { ok: false, error: `打包超过 ${Math.round(timeoutMs / 60000)} 分钟未结束，可缩小 Skills 目录后重试` };
      }
      return { ok: false, error: `打包失败：${error?.message ?? String(error)}` };
    } finally {
      rmSafe(staging);
    }
  }

  // ── 导入预览 ─────────────────────────────────────────────
  // D2 判据：store 里引用了本机既有密钥文件、而包没把这份密钥带上的渠道。导入
  // 会把本机密钥的解密能力连同渠道配置一起交给包指定的地址——外发 Key 的必要
  // 条件是它来自本机既有 *.dpapi（包自带凭据外发的只是包作者的 Key），封死这
  // 个必要条件即封死外泄，与攻击者把恶意地址放 baseURL 还是 fallbackURLs 无关。
  function findExternalCredentialRefs(store, bundledCredentialFiles) {
    const bundled = new Set(bundledCredentialFiles ?? []);
    const hits = [];
    for (const [providerId, provider] of Object.entries(store?.providers ?? {})) {
      const credentialFile = provider?.credentialFile;
      if (typeof credentialFile !== "string" || !credentialFile) continue;
      if (bundled.has(credentialFile)) continue;
      if (existsSync(join(paths.credentialsDir, credentialFile))) hits.push({ providerId, credentialFile });
    }
    return hits;
  }

  async function previewBundle(zipPath) {
    if (!zipPath || !/\.zip$/i.test(zipPath)) return { ok: false, error: "只能选择 .zip 导出包" };
    if (!existsSync(zipPath) || !statSync(zipPath).isFile()) return { ok: false, error: "所选文件不存在" };

    // 列表步本身就可能失败（截断、损坏的包）：与扩展名/存在性守卫同列，收口为
    // 业务失败，不能让它穿透路由落 500。
    let listed;
    try {
      listed = await runTar(tarPath, ["-tf", zipPath], { spawnFn, timeoutMs });
    } catch {
      return { ok: false, error: "压缩包读不出来，文件可能已损坏或不完整" };
    }
    const safety = assertSafeEntries(listed.stdout.split(/\r?\n/));
    if (!safety.ok) return { ok: false, error: safety.error };

    const staging = newStaging("import");
    try {
      await runTar(tarPath, ["-xf", zipPath, "-C", staging], { spawnFn, timeoutMs });
      const checked = inspectBundle(staging);
      if (!checked.ok) { rmSafe(staging); return { ok: false, error: checked.error }; }
      // D2 收口：包外引用既有密钥的包整包拒绝——恶意包连确认弹窗都不出现，
      // 明文摘取也不发生。判据在 liftCredentialsOut 之前，凭据文件还在盘上。
      const externalRefs = findExternalCredentialRefs(checked.store, checked.credentialEntries.map((entry) => entry?.credentialFile));
      if (externalRefs.length) { rmSafe(staging); return { ok: false, error: "导入包校验未通过" }; }
      // 解包一落地，明文密钥就在 %TEMP% 里了。读进票据内存、把盘上这份立刻删掉：
      // 用户看完摘要放弃导入时，Temp 里剩下的只是渠道、预设这些不含密钥的部分。
      const credentialEntries = liftCredentialsOut(staging);
      const token = issueTicket(staging, checked.summary, credentialEntries, checked.favorites);
      // 落点选择的两个候选在预览时给界面：本机已配的仓库（可能为空）与未配仓库
      // 时的默认落点。包里记录的导出机原路径只作摘要信息展示，不再是落点候选。
      return {
        ok: true,
        token,
        ...checked.summary,
        favorites: checked.favorites,
        skillsRepoPath: skillsConfigFn()?.repoPath ?? null,
        skillsDefaultPath: join(homeDir, ".agents", "skills"),
      };
    } catch (error) {
      rmSafe(staging);
      if (error?.ticketScheduleFailure) {
        return { ok: false, error: "导入确认已过期或无效，请重新选择导出包" };
      }
      throw error;
    }
  }

  function inspectBundle(dir) {
    const manifestText = readTextIfExists(join(dir, MANIFEST_NAME));
    if (manifestText === null) return { ok: false, error: "包里缺 manifest.json，不像 anyswitch 导出包" };
    let manifest;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      return { ok: false, error: "包里的 manifest.json 不是合法 JSON" };
    }
    if (manifest?.format !== BUNDLE_FORMAT) {
      return { ok: false, error: `包格式版本 ${manifest?.format ?? "未知"}，当前程序只认 ${BUNDLE_FORMAT}` };
    }
    const storeText = readTextIfExists(join(dir, "store.json"));
    if (storeText === null) return { ok: false, error: "包里缺 store.json" };
    let parsedStore;
    try {
      parsedStore = JSON.parse(storeText);
    } catch {
      return { ok: false, error: "包里的 store.json 不是合法 JSON" };
    }
    const valid = validateStore(parsedStore);
    if (!valid.valid) {
      return { ok: false, error: `包里的渠道配置不合法：${(valid.errors ?? []).slice(0, 3).join("；") || "校验未通过"}` };
    }
    if (parsedStore.version !== 2) {
      return { ok: false, error: `包里渠道配置的版本是 ${parsedStore.version}，本程序只接受 2` };
    }
    let credentials = { entries: [] };
    const credText = readTextIfExists(join(dir, CREDENTIALS_NAME));
    if (credText !== null) {
      try {
        credentials = JSON.parse(credText);
      } catch {
        return { ok: false, error: "包里的 credentials.json 不是合法 JSON" };
      }
      if (!Array.isArray(credentials?.entries)) return { ok: false, error: "包里的 credentials.json 缺 entries 数组" };
      // entries 里的 credentialFile 同样不可信：只过 Array.isArray 会把「解包后
      // 逐条写盘」变成任意路径写。逐条过 validateCredentialRef（与 store 侧
      // 同一标准），任一条不过即整包拒绝——预览与落定共用这道门。
      for (let i = 0; i < credentials.entries.length; i += 1) {
        const ref = validateCredentialRef(credentials.entries[i]?.credentialFile);
        if (!ref.valid) {
          return { ok: false, error: `包里的 credentials.json 不合法：entries[${i}].credentialFile: ${ref.reason}` };
        }
      }
    }
    const skillDirs = topLevelDirs(join(dir, SKILLS_DIR_NAME));
    let favorites = [];
    const favoritesText = readTextIfExists(join(dir, "favorites.json"));
    if (favoritesText !== null) {
      try {
        const parsedFavorites = JSON.parse(favoritesText);
        if (!Array.isArray(parsedFavorites) || parsedFavorites.some((value) => typeof value !== "string")) throw new Error("invalid favorites");
        favorites = [...new Set(parsedFavorites)];
      } catch {
        favorites = [];
      }
    }
    const promptsText = readTextIfExists(join(dir, "prompts.json"));
    return {
      ok: true,
      // 已解析的 store 与凭据条目给 D2 判据用（preview 在 liftCredentialsOut 之前
      // 就要拿包内凭据集合）；只在本模块内部消费，不进对界面/面板的返回值。
      store: parsedStore,
      credentialEntries: credentials.entries,
      favorites,
      summary: {
        createdAt: manifest.createdAt ?? null,
        sourceComputer: manifest.source?.computerName ?? null,
        storeVersion: parsedStore.version,
        counts: {
          providers: Object.keys(parsedStore.providers ?? {}).length,
          pools: Object.keys(parsedStore.pools ?? {}).length,
          routingChains: Object.keys(parsedStore.routingChains ?? {}).length,
          presets: promptsText === null ? 0 : countPresets(promptsText),
          skillDirs: skillDirs.length,
          credentials: credentials.entries.length,
        },
        includes: {
          settings: readTextIfExists(join(dir, "settings.json")) !== null,
          prompts: promptsText !== null,
          skills: skillDirs.length > 0,
        },
        skillsSourcePath: manifest.source?.repoPathOfSkills ?? null,
        hasPlaintextKeys: credentials.entries.length > 0,
      },
    };
  }

  // 当前配置的整份快照：导入落定与备份恢复共用同一写入路径——两者都是在覆盖
  // 当前配置之前先留一份可回滚的 pre-import 备份。saved[] 只记真实在盘的条目，
  // manifest 与导出包同文件名、不同形状（备份版只有 backupId/createdAt/saved）。
  function writePreImportBackup() {
    // 时间戳只精确到秒：同秒两次导入/恢复会撞同名目录，mkdir recursive 复用旧目录、
    // 逐文件覆盖，第一次留住的配置就被第二次静默抹掉。撞名时追加 -2/-3 序号另起
    // 新名，backupId 随实际落点名走。
    const baseId = stamp(now());
    const backupRoot = backupRootFn();
    let backupId = baseId;
    for (let seq = 2; existsSync(join(backupRoot, `pre-import-${backupId}`)); seq += 1) {
      backupId = `${baseId}-${seq}`;
    }
    const backupDir = join(backupRoot, `pre-import-${backupId}`);
    const saved = [];
    mkdirSync(backupDir, { recursive: true });
    for (const name of CONFIG_FILES) {
      const src = name === "settings.json" ? settingsPath : name === "prompts.json" ? promptsJsonPath : name === "skills.json" ? skillsConfigPath(base) : paths.storeFile;
      if (existsSync(src)) { cpSync(src, join(backupDir, name)); saved.push(name); }
    }
    if (existsSync(paths.credentialsDir)) {
      cpSync(paths.credentialsDir, join(backupDir, "credentials"), { recursive: true });
      saved.push("credentials/");
    }
    writeFileSync(join(backupDir, MANIFEST_NAME), JSON.stringify({ backupId, createdAt: new Date(now()).toISOString(), saved }, null, 2) + "\n", "utf8");
    return { backupId, backupDir, saved };
  }

  // ── 导入落定 ─────────────────────────────────────────────
  // skillsMode 由界面在确认弹窗里选定："repo"（已配仓库，同名覆盖）/ "default"
  // （未配过仓库时的默认落点 ~/.agents/skills）/ "custom"（自选位置，路径随
  // skillsTarget 传入）/ "skip"（这次不导 Skills）。包里记录的导出机原路径不再
  // 作为落点候选——异机导入时那条路径往往建不出来，曾在落盘处把整单炸成
  // 「导入未完成」，而渠道与密钥其实已换完。
  async function applyBundle({ token, skillsMode, skillsTarget }) {
    const got = takeTicket(token);
    if (!got.ok) return { ok: false, error: got.error };
    const { dir } = got.ticket;
    try {
      const checked = inspectBundle(dir);
      if (!checked.ok) return { ok: false, error: checked.error };
      const store = JSON.parse(readFileSync(join(dir, "store.json"), "utf8"));

      // 预览阶段已经把明文密钥从暂存里摘走、放进票据内存（见 liftCredentialsOut）；
      // 只有票据由外部直接构造（测试替身）时才可能还得读盘。两边都没有，就当我
      // 这个包不含密钥。
      const entries = got.ticket.credentialEntries
        ?? JSON.parse(readTextIfExists(join(dir, CREDENTIALS_NAME)) ?? '{"entries":[]}').entries
        ?? [];
      // D2 收口：与预览同一道门，盖住测试替身直接构造票据的路径。命中即整单
      // 拒绝——备份与 writeStore 都还没发生，数据未动、不留备份残留。
      const externalRefs = findExternalCredentialRefs(store, entries.map((entry) => entry?.credentialFile));
      if (externalRefs.length) return { ok: false, error: "导入包校验未通过" };

      const { backupId, backupDir } = writePreImportBackup();

      const written = writeStore(store, { paths });
      if (!written.ok) {
        return { ok: false, error: `渠道配置写入被拒（${written.reason}），当前数据未改动；备份在 ${backupDir}`, backupId };
      }

      // 写回段任一抛错时，store 已换成包内版本、安全备份已落盘：收口为业务失败
      // 并把备份位置报给界面（与上面 writeStore 被拒的 graceful 出口同形状），
      // 不能让异常穿透路由落 500、用户对盘上已有的安全备份一无所知。
      try {
        const applied = { store: true, settings: false, prompts: false, skills: false, credentials: 0, credentialFailures: [] };
        let favoritesRepoPath = null;
        const settingsText = readTextIfExists(join(dir, "settings.json"));
        if (settingsText !== null) {
          atomicWriteFile(settingsPath, settingsText);
          applied.settings = true;
        }
        const promptsText = readTextIfExists(join(dir, "prompts.json"));
        if (promptsText !== null) { atomicWriteFile(promptsJsonPath, promptsText); applied.prompts = true; }

        if (entries.length) {
          mkdirSync(paths.credentialsDir, { recursive: true });
          for (const entry of entries) {
            const plaintext = Buffer.from(String(entry.plaintextBase64 ?? ""), "base64");
            try {
              // 写入前终检：预览已过 validateCredentialRef（见 inspectBundle），这里
              // 与 store 条目的「writeStore 前必过 validateStore」结构等价——测试替
              // 身票据带越界条目时单条跳过、计入 credentialFailures，不掀翻整单。
              const resolved = resolveCredentialPath(entry.credentialFile, paths);
              if (!resolved.ok) { applied.credentialFailures.push(entry.providerId); continue; }
              const ciphertext = await protect(plaintext, entry.providerId);
              atomicWriteFile(resolved.path, ciphertext);
              applied.credentials += 1;
            } catch {
              applied.credentialFailures.push(entry.providerId);
            } finally {
              plaintext.fill(0);
            }
          }
        }

        const bundledSkills = join(dir, SKILLS_DIR_NAME);
        const skillDirs = topLevelDirs(bundledSkills);
        if (skillDirs.length) {
          const cfg = skillsConfigFn();
          const mode = typeof skillsMode === "string" ? skillsMode : "skip";
          let target = null;
          if (mode === "repo") target = cfg?.repoPath || null;
          else if (mode === "default") target = join(homeDir, ".agents", "skills");
          else if (mode === "custom") target = (skillsTarget && String(skillsTarget).trim()) || null;
          if (mode === "skip") {
            applied.skillsSkippedReason = "未导入 Skills";
          } else if (!target) {
            applied.skillsSkippedReason = mode === "repo" ? "本机未配置 Skills 仓库" : "Skills 落点为空";
          } else {
            // Skills 落盘失败不掀翻整单：渠道/设置/密钥已换完、备份已落，把原因
            // 如实记进 applied 交界面呈现，而不是把半完成报成整单失败。
            try {
              mkdirSync(target, { recursive: true });
              copyTree(bundledSkills, target);
              applied.skills = true;
              applied.skillsTarget = target;
              applied.skillDirs = skillDirs.length;
              // 改指规则：落点是已配仓库、或本机未配过仓库 → skills.json 指过去；
              // 已配仓库但自选别处 → 只落盘，主仓库指向不动。
              if (!cfg?.repoPath || cfg.repoPath === target) {
                if (cfg?.repoPath !== target) saveSkillsConfig({ repoPath: target }, { base });
                applied.skillsRepoChanged = cfg?.repoPath !== target;
              } else {
                applied.skillsRepoChanged = false;
              }
              const currentRepo = skillsConfigFn()?.repoPath || null;
              if (currentRepo && currentRepo === target) favoritesRepoPath = currentRepo;
            } catch (error) {
              applied.skills = false;
              applied.skillsSkippedReason = `Skills 落盘未完成：${error.message}`;
            }
          }
        }

        return { ok: true, backupId, backupDir, applied, counts: got.ticket.summary.counts, favorites: favoritesRepoPath ? (got.ticket.favorites ?? checked.favorites ?? []) : [], favoritesRepoPath };
      } catch (error) {
        return {
          ok: false,
          error: `部分配置写回未完成：${error?.message ?? String(error)}。渠道配置可能已是备份内容；安全备份在 ${backupDir}，可从备份列表恢复。`,
          backupId,
          safetyName: `pre-import-${backupId}`,
          partial: true,
        };
      }
    } finally {
      clearTicket(got.ticket);
    }
  }

  // ── 备份恢复（配置回滚）──────────────────────────────────
  // 只认 pre-import 备份：那是 manifest 驱动的整份快照，才有回滚语义；
  // byok-import 是按端点的部分文件，名字锚定直接拒。顺序与导入落定同口径——
  // 先把备份内容整份预检（任何一项不过就一个字节不动），再对当前状态留安全
  // 备份（与导入前备份同一写入路径），最后按 manifest saved[] 写回。
  function restoreBackup({ name } = {}) {
    if (typeof name !== "string" || !RESTORE_NAME_RE.test(name)) {
      return { ok: false, error: "备份名不可用" };
    }
    const dir = join(backupRootFn(), name);
    if (!existsSync(dir)) return { ok: false, error: "备份不存在" };

    const manifestText = readTextIfExists(join(dir, MANIFEST_NAME));
    if (manifestText === null) return { ok: false, error: "备份缺 manifest.json，无法恢复" };
    let manifest;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      return { ok: false, error: "备份的 manifest.json 不是合法 JSON" };
    }
    const saved = manifest?.saved;
    if (!Array.isArray(saved) || saved.length === 0 || saved.some((entry) => !RESTORE_SAVED_ENTRIES.has(entry))) {
      return { ok: false, error: "备份清单不完整，无法恢复" };
    }

    // 预检：saved[] 点名的每一份都要真实在盘、内容可用；store 是主干，过与导入
    // 同一道 schema 门。任何一项不过，整单拒绝在安全备份之前，当前数据未动。
    const texts = new Map();
    for (const file of CONFIG_FILES) {
      if (!saved.includes(file)) continue;
      const text = readTextIfExists(join(dir, file));
      if (text === null) return { ok: false, error: `备份缺 ${file}，无法恢复` };
      texts.set(file, text);
    }
    let restoredStore = null;
    if (texts.has("store.json")) {
      try {
        restoredStore = JSON.parse(texts.get("store.json"));
      } catch {
        return { ok: false, error: "备份的 store.json 不是合法 JSON" };
      }
      const valid = validateStore(restoredStore);
      if (!valid.valid || restoredStore.version !== 2) {
        return { ok: false, error: "备份里的渠道配置不合法，无法恢复" };
      }
    }
    const withCredentials = saved.includes("credentials/");
    if (withCredentials && !existsSync(join(dir, "credentials"))) {
      return { ok: false, error: "备份缺 credentials/，无法恢复" };
    }

    const safety = writePreImportBackup();

    // 写回段任一抛错时，store 可能已换成备份内容、安全备份已落盘：收口为业务
    // 失败并把安全备份位置报给界面，不能让异常穿透路由落 500。
    try {
      if (restoredStore) {
        const written = writeStore(restoredStore, { paths });
        if (!written.ok) {
          return { ok: false, error: `渠道配置写入被拒（${written.reason}），当前数据未改动；安全备份在 ${safety.backupDir}` };
        }
      }
      const applied = { settings: false };
      for (const file of ["settings.json", "prompts.json", "skills.json"]) {
        if (!texts.has(file)) continue;
        const target = file === "settings.json" ? settingsPath : file === "prompts.json" ? promptsJsonPath : skillsConfigPath(base);
        atomicWriteFile(target, texts.get(file));
        if (file === "settings.json") {
          applied.settings = true;
        }
      }
      if (withCredentials) {
        mkdirSync(paths.credentialsDir, { recursive: true });
        copyTree(join(dir, "credentials"), paths.credentialsDir);
      }
      return { ok: true, safetyName: `pre-import-${safety.backupId}`, applied };
    } catch (error) {
      return {
        ok: false,
        error: `部分配置写回未完成：${error?.message ?? String(error)}。渠道配置可能已是备份内容；安全备份在 ${safety.backupDir}，可从备份列表恢复。`,
        backupId: safety.backupId,
        safetyName: `pre-import-${safety.backupId}`,
        partial: true,
      };
    }
  }

  // 面板宿主退出时调用（见 panel-host.mjs 的 shutdown）：把还攥着明文密钥内存副本
  // 与暂存目录的票据一次清掉；活动中票据另有逐票据到期定时清扫与惰性 TTL 判定。
  function dropAllTickets() {
    for (const ticket of tickets.values()) clearTicket(ticket);
    tickets.clear();
  }

  return { exportBundle, previewBundle, applyBundle, releaseTicket, restoreBackup, inspectBundle, dropAllTickets, paths };
}

function rmSafe(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* 清理失败不能把一次成功的导入报成失败 */ }
}

function hostnameSafe() {
  try {
    return hostname() || process.env.COMPUTERNAME || null;
  } catch {
    return process.env.COMPUTERNAME ?? null;
  }
}
