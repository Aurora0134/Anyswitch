import { createServer, request } from "node:http";
import { createOpenAIHandler, normalizeDeveloperRole, openAIError } from "./openai-handler.mjs";
import { parseOpenAIPath, buildOpenAIPath, AGENT_SEGMENT_SEPARATOR, AGGREGATE_ENTRY_SEGMENT } from "./openai-path.mjs";
import { createHandler, errorBody } from "./handler.mjs";
import { sendJson, runStreamWithKeepAlive, openAIStreamChannel, anthropicStreamChannel, responsesStreamChannel, appendFailoverContext, logIdentitySegment } from "./stream-pipe.mjs";
import { translateResponsesRequest } from "./responses-translate.mjs";
import { validateStore } from "../store/store-schema.mjs";
import { isPoolFailoverStatus, resolvePool } from "../channels/pool-routing.mjs";
import { deriveVisibleChannels } from "../channels/pool-providers.mjs";
import { isChainFailoverStatus, buildChainRuntime, AUTO_MODEL, resolveVirtualModelEntry } from "../channels/chain-routing.mjs";
import { sanitizeInstanceId, INSTANCE_ID_MAX_LEN } from "../agents/agent-metrics.mjs";
import { instanceIdFromSocket, bindLateSocketInstance, socketFallbackClientPid, SOCKET_OVERRIDE_AGENT_IDS, UNTRUSTED_INSTANCE_HEADER_AGENT_IDS } from "../agents/late-socket-instance.mjs";
import { wireIdToStatModel, wireIdToTargetId } from "./wire-id.mjs";
import { unpackChannelModelSlug, CHANNEL_MODEL_SEPARATOR } from "../channels/channel-model-slug.mjs";
import { relayTokenAccepted } from "../launchers/pi-relay-token.mjs";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
// Single source of truth for the relay's loopback port. Every launcher
// (zcode/dsh/pi/opencode/qoder) imports this instead of carrying its
// own hardcoded copy, so a launcher can never drift onto a different port than
// the resident relay (relay-host.mjs) binds.
export const DEFAULT_RELAY_PORT = 47821;

// Liveness + identity + self-health probe for the relay's own port. GET / must
// answer a JSON body whose service field is "anyswitch-relay" (see the root
// route) — a bare 200 from some unrelated loopback service must not count.
//
// `serving` keeps exactly the old boolean meaning, so every port-ownership
// decision that depends on it is unchanged (a foreign listener still reads as
// not-serving). `degraded` answers a question the old probe could not ask at
// all — "is this relay still ABLE to serve?" — which is why a 70-minute total
// outage on 2026-10-05 stayed invisible while every probe kept answering.
export function probeRelayHealth(port) {
  const notServing = { serving: false, degraded: false, consecutiveFailures: 0, lastFailureKind: null };
  return new Promise((resolve) => {
    const req = request(`http://127.0.0.1:${port}/`, { method: "GET", timeout: 2000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(notServing);
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const service = parsed?.service;
          if (service !== "anyswitch-relay" && service !== "apicred-relay") {
            resolve(notServing);
            return;
          }
          resolve({
            serving: true,
            degraded: parsed?.degraded === true,
            consecutiveFailures: Number.isFinite(parsed?.consecutiveFailures) ? parsed.consecutiveFailures : 0,
            lastFailureKind: typeof parsed?.lastFailureKind === "string" ? parsed.lastFailureKind : null,
          });
        } catch {
          resolve(notServing);
        }
      });
      res.on("error", () => resolve(notServing));
    });
    req.on("error", () => resolve(notServing));
    req.on("timeout", () => { req.destroy(); resolve(notServing); });
    req.end();
  });
}

// Boolean view, for the many callers whose question really is only "is our relay
// answering on this port?".
export function probeRelay(port) {
  return probeRelayHealth(port).then((health) => health.serving);
}

// 已知端点 id 白名单（与 usage-journal 的 agentId 枚举一致）。显式
// x-agent-id 只接受其中的已知值（trim + 小写归一）；未知值视为配置错误
// 或非授权客户端，一律回落 UA 识别与兜底，杜绝幽灵端点 id 进入 journal、
// 面板分桶和链路由查询。
const KNOWN_AGENT_IDS = new Set(["zcode", "dsh", "kimi", "pi", "qoder", "opencode", "claude", "codex", "grok", "workbuddy"]);

function explicitAgentId(headers) {
  const raw = headers["x-agent-id"];
  if (typeof raw !== "string") return null;
  const id = raw.toLowerCase().trim();
  return KNOWN_AGENT_IDS.has(id) ? id : null;
}

// 可选的实例标签头（同一端点多实例分别统计）。与 x-agent-id 不同，这不是
// 白名单值域——任何符合字符集规则的字符串都是合法实例 id；非法值静默丢弃
// （sanitizeInstanceId），绝不因此拒绝请求。x-agent-id 的值域不受此影响。
function explicitInstanceId(headers) {
  return sanitizeInstanceId(headers["x-agent-instance"]);
}

// Socket→PID 兜底实例标签（机制见 instance-socket-owner.mjs）。override 集合
// （SOCKET_OVERRIDE_AGENT_IDS）与头值不可信集合（UNTRUSTED_INSTANCE_HEADER_AGENT_IDS，
// 均在 late-socket-instance.mjs）之外，x-agent-instance 头仍是唯一正源且优先；
// 只有头缺失（或非法被静默丢弃）时，才对多实例端点（白名单在
// late-socket-instance.mjs，与 agent-metrics 的 instanceBuckets 口径一致：
// kimi/opencode/pi/codex/grok/dsh/qoder/claude）用 netstat 快照反查 keep-alive
// 连接对端进程，合成 "<agentId>-<pid>"。qoder 的头通道天生不存在——它的 provider
// 配置写不进自定义请求头——socket 兜底是它唯一的实例身份。override 端点（pi）
// 相反：头存在仅为满足托管配置的占位符（models.json 缺变量启动即抛错），值是折
// 不进进程身份的随机标签——头照发但不采用，身份一律以连接属主进程归一，socket
// 未解析时按无身份处理、走迟到绑定。opencode 属于同一档但另加会话头：它 2.x 起
// 用一个常驻服务代发所有终端的请求，环境标签被首个启动器冻住，所以会话头
// （opencode-sess-<会话 id>）才是正源，头值同样不采用。zcode 的实例身份正源
// 同样是会话头（x-session-id → zcode-sess-<会话 id>，见 zcodeSessionInstanceId）；
// 它不进 socket 兜底集合——桌面端 Electron utility 进程跨会话共享连接池，pid
// 粒度到不了会话；连接属主 pid 只用于给会话行定 surface（desktop/cli），不做
// 身份。会话头缺失/非法时回落聚合桶，不拒绝请求。
// claude 在列是因为它的桌面端不经过本机启动器：桌面端把网关直接指向常驻中继
// （没有每会话上报器），反查属主进程是它唯一的身份来源；经启动器起的 Claude
// Code 仍走自己的 per-launch 中继、仍有上报器行，两条路径互斥不重复计数。
// pid === process.pid 说明该 socket 归 relay 自己（自环/进程内转发），同样不
// 兜底，避免把 relay 进程伪造成一个实例。
// 两条路径的 id 都在 collector.startRequest 内过 normalizeInstanceId（消费侧
// 归一，读 scanProcesses 缓存，不在请求热路径上新增 spawn）：launcher 注入的
// "<cwd基名>-<launcher pid>" 折入规范的 "<agentId>-<客户端 pid>"；socket 兜底
// 本已规范，归一对它是恒等映射。
function instanceIdForRequest(req, agentId, deps, preSocketPid) {
  const id = agentId ?? "";
  // 会话头优先于一切：opencode、workbuddy 与 zcode 的实例身份只能是会话粒度
  // （见 opencodeSessionInstanceId / workbuddySessionInstanceId /
  // zcodeSessionInstanceId）。
  if (id === "opencode") {
    const sessionId = opencodeSessionInstanceId(req.headers);
    if (sessionId !== null) return sessionId;
  }
  if (id === "workbuddy") {
    const sessionId = workbuddySessionInstanceId(req.headers);
    if (sessionId !== null) return sessionId;
  }
  if (id === "zcode") {
    const sessionId = zcodeSessionInstanceId(req.headers);
    // workflow actor / subagent / 侧聊一律铸在母会话行上：会话库的 parent_id
    // 是确定性的正源，collector 把它折成同步映射（15s 会话缓存），这里只做
    // 一次查表。journal、实例桶、端点账、面徽标、终端归属随之全部同源。
    // 映射未就绪（冷缓存 / 老 relay 注入）时原样回落，绝不丢请求。命中会话头
    // 就驱动 relay 自持刷新派生表：面板没开着时映射也必须保持热，否则整批
    // 后台子会话会在冷窗口里铸成独立实例。刷新是异步且节流的，不进等待链。
    if (sessionId !== null) {
      deps.metricsCollector?.noteZcodeSessionRequest?.();
      return deps.metricsCollector?.resolveZcodeParentRowId?.(sessionId) ?? sessionId;
    }
  }
  // override 端点（pi）与头值不可信的端点（opencode 的环境标签被共用服务冻住，
  // 见上）跳过「头值」这一档，身份一律由连接属主进程归一。
  if (!SOCKET_OVERRIDE_AGENT_IDS.has(id) && !UNTRUSTED_INSTANCE_HEADER_AGENT_IDS.has(id)) {
    const explicit = explicitInstanceId(req.headers);
    if (explicit !== null) return explicit;
  }
  return instanceIdFromSocket(req, id, deps, preSocketPid);
}

// codex 会话粒度的实例身份正源。codex 核心客户端（GUI app-server 与 CLI 共用）
// 发往 Responses 端点的每个请求体都带 prompt_cache_key，值即会话 id——GUI 全部
// 会话复用一个引擎进程、CLI 进程退出后 socket 兜底随之消失，进程粒度对 codex
// 两头都不成立，会话 id 才是稳定身份。内部子会话（guardian/compact 内部调用）
// 的值是 "{source}:{parent_thread_id}" 形状，冒号本就在实例 id 白名单内。
// 清洗用与 sanitizeInstanceId 同一白名单字符集（非法字符折成 "-"），给
// "codex-sess-" 前缀留位后截断，终审仍过 sanitizeInstanceId；洗不出有效字符或
// 不是字符串时返回 null，归属回落到头/兜底，与今天完全一致。
const CODEX_SESSION_PREFIX = "codex-sess-";
// 会话 id → 会话行 id 的共用清洗：白名单字符集外的字符折成 "-"，给前缀留位后
// 截断，终审仍过 sanitizeInstanceId（洗不出有效字符返回 null）。
function sessionRowId(prefix, raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]+/g, "-");
  if (cleaned.length === 0) return null;
  const value = cleaned.slice(0, INSTANCE_ID_MAX_LEN - prefix.length);
  return sanitizeInstanceId(prefix + value);
}

function codexSessionInstanceId(body) {
  return sessionRowId(CODEX_SESSION_PREFIX, body?.prompt_cache_key);
}

// opencode 会话粒度的实例身份正源。opencode 2.x 把所有 TUI 的模型请求交给一个
// 常驻的 `serve --service` 子进程代发，而那个服务是全局单例：它从「第一个拉起
// 它的启动器」继承环境变量，之后无论用户在哪个终端里开会话，标签都是那一个。
// 进程粒度对它因此不成立（一条 TUI 一个进程号，但请求根本不经它的连接）。
// 会话头是可靠的：2.1.1 里每个 chat 请求都带 x-opencode-session，值即会话
// id（另有两个同值旁路头，取第一个可用的）。
const OPENCODE_SESSION_PREFIX = "opencode-sess-";
const OPENCODE_SESSION_HEADERS = ["x-opencode-session", "x-opencode-session-id", "x-session-affinity"];
function opencodeSessionInstanceId(headers) {
  for (const name of OPENCODE_SESSION_HEADERS) {
    const id = sessionRowId(OPENCODE_SESSION_PREFIX, headers?.[name]);
    if (id !== null) return id;
  }
  return null;
}

// WorkBuddy 会话粒度的实例身份正源。CLI 内核把 X-Conversation-ID 无条件带在每个
// 模型请求上（prepare_http 头注入链无自定义模型豁免，设
// CODEBUDDY_SKIP_INTERNAL_HEADERS 才剥离），值即产品会话 id——与
// ~/.workbuddy/sessions/<pid>.json 的 sessionId 同源。pid 粒度对它不成立：runtime
// 是池化的，同一会话在一次运行里可换多个 pid（2026-11-01：同会话 20 分钟
// 换 3 个 pid），进程扫描侧的会话行归一（agent-metrics 的
// WORKBUDDY_SESSION_ROW_PREFIX）与这条请求通道共用同一行 id 形状。
const WORKBUDDY_SESSION_PREFIX = "workbuddy-sess-";
function workbuddySessionInstanceId(headers) {
  return sessionRowId(WORKBUDDY_SESSION_PREFIX, headers?.["x-conversation-id"]);
}

// zcode 会话粒度的实例身份正源。zcode CLI/桌面端（同一份 adapters 代码）发往
// relay 的每个模型请求都带 x-session-id 会话头（zcode-src 的
// runner-attribution.ts，值形如 sess_<id>）。桌面端 Electron utility 进程跨
// 会话共享连接池、CLI 进程随终端窗口生灭，pid 粒度两头都锚不住会话——这与
// opencode 的处境同构，会话头是唯一能区分同台多会话的稳定身份。头缺失或清洗
// 后无有效字符时返回 null，归属回落聚合桶，与今天完全一致。
const ZCODE_SESSION_PREFIX = "zcode-sess-";
function zcodeSessionInstanceId(headers) {
  return sessionRowId(ZCODE_SESSION_PREFIX, headers?.["x-session-id"]);
}

// 终端归属桥 feed 的行 id 对齐：客户端发到 x-session-id 的值已被
// runner-attribution.ts 的 normalizeModelSessionIdForAttribution 剥掉内部前缀
//（sess_ 与 subagent_agent_ 顺序各剥一次、剥空不算），而 session-scan 扫出的
// 会话 meta.id 带原始前缀——不先做同一套剥除，请求路径铸的 zcode-sess-<uuid>
// 与 feed 行 id 永远对不上。规则与客户端逐字一致。
const ZCODE_SESSION_INTERNAL_PREFIXES = ["sess_", "subagent_agent_"];
function zcodeSessionRowIdForJoin(rawId) {
  if (typeof rawId !== "string") return null;
  let id = rawId;
  for (const prefix of ZCODE_SESSION_INTERNAL_PREFIXES) {
    if (id.startsWith(prefix) && id.length > prefix.length) id = id.slice(prefix.length);
  }
  return sessionRowId(ZCODE_SESSION_PREFIX, id);
}

// zcode 会话行的 surface（desktop/cli）定档原料：请求 socket 的连接属主 pid。
// pid 不做实例身份（见上方头值注释段），只供 agent-metrics 沿进程谱系判面
// （zcodeSurfaceFromOwnerPid）；快照 miss 判不了就返回 null，行不贴面、不猜。
// 仅 zcode 会话行的请求需要它，其余请求恒 null。
function zcodeSurfacePidForRequest(req, instanceId, deps) {
  if (typeof instanceId !== "string" || !instanceId.startsWith(ZCODE_SESSION_PREFIX)) return null;
  const pid = deps.socketOwner?.lookup({ localPort: req.socket.localPort, remotePort: req.socket.remotePort }) ?? null;
  return typeof pid === "number" && Number.isFinite(pid) && pid > 0 && pid !== process.pid ? pid : null;
}

// 会话扫描结果 → 终端归属桥的 feed 行：与请求路径同一套行 id 形状（join 两端
// 必须同源，否则永远对不上），project 必须可读才能按 cwd 匹配。
function sessionJoinRows(metas, toRowId, allowRowIds = null) {
  // 同一行 id 可能因 64 字符截断或多次扫描出现多条（zcode 现场 1067 行里
  // 253 条重键）。桥的判据是「唯一命中」，重复行只会让唯一匹配恒失效：按行
  // id 去重、保留 lastActive 最大的那条，顺序仍按首次出现（面板输出稳定）。
  // allowRowIds 非空时只留「看板上真有实例行」的 row id——历史会话与已并入
  // 母行的子会话本来就绑不上，留着只会让唯一命中判据恒失效。
  const byRowId = new Map();
  for (const meta of Array.isArray(metas) ? metas : []) {
    if (!meta || typeof meta.id !== "string") continue;
    const rowId = toRowId(meta.id);
    if (rowId === null || typeof meta.project !== "string" || meta.project === "") continue;
    if (allowRowIds instanceof Set && !allowRowIds.has(rowId)) continue;
    const row = {
      id: rowId,
      cwd: meta.project,
      lastActive: typeof meta.lastActive === "number" && Number.isFinite(meta.lastActive) ? meta.lastActive : null,
      originator: typeof meta.originator === "string" ? meta.originator : null,
    };
    const previous = byRowId.get(rowId);
    if (previous === undefined || (row.lastActive ?? 0) > (previous.lastActive ?? 0)) byRowId.set(rowId, row);
  }
  return [...byRowId.values()];
}

// WB 会话注册表 → 桥 feed 行。通用 sessionJoinRows 的形状够用（id/cwd/
// lastActive/originator），但 WB 的 originator 判据不同：注册表没有 originator
// 字段，桌面来源靠「该 pid 的 runtime 带本地 server 端点」判（GUI 双击起的
// 会话注册表带 url/endpoint/mode:local，终端 CLI 起的没有）——桌面会话不该抢
// CLI 终端的绑定，与 codex 桥排除 desktop 同向。判不出就是 CLI（不排除）。
function workbuddySessionJoinRows(metas, toRowId) {
  return (Array.isArray(metas) ? metas : [])
    .map((meta) => {
      if (!meta || typeof meta.id !== "string") return null;
      const rowId = toRowId(meta.id);
      if (rowId === null || typeof meta.project !== "string" || meta.project === "") return null;
      const originator = typeof meta.originator === "string" && meta.originator.length > 0
        ? meta.originator
        : (meta.isDesktop === true ? "desktop" : null);
      return {
        id: rowId,
        cwd: meta.project,
        lastActive: typeof meta.lastActive === "number" && Number.isFinite(meta.lastActive) ? meta.lastActive : null,
        originator,
      };
    })
    .filter(Boolean);
}

// codex 后台/内部请求判定（记忆流水线、guardian 审批、缓存预热、GUI 线程
// 标题/摘要生成等由引擎或桌面端自己发起的模型请求，不是用户对话流量）。
// codex 核心客户端给这类请求带线上标记，命中其一即后台请求：
//   - x-codex-turn-metadata 头（JSON）的 request_kind ∈ {memory, prewarm}
//     （该字段枚举全表即 turn / prewarm / compaction / memory 四值）
//   - 同一份 metadata 的 thread_source 或 turn_trigger 命中后台取值表
//   - x-openai-subagent 头存在（memory_consolidation / guardian 专用通道）
//   - x-openai-memgen-request: true 头（记忆整理专用）
// thread_source 是引擎 ThreadSource 的序列化值：内建
// user/subagent/guardian_review/memory_consolidation 之外，Feature(String)
// 变体把任意字符串原样透传——桌面 GUI 的隐藏辅助线程（标题/描述/摘要/标题
// 重拟、建议安全分类、听写清理等 ephemeral 元数据线程，模型硬编码
// gpt-5.6-luna、effort=low）就以 feature 名出现在这里；turn_trigger 与线程
// 同源同值，按同一张表双保险判定。取值表只收已核实的隐藏辅助流：引擎内部
// 的 memory_consolidation/guardian_review/guardian_classifier，GUI 元数据
// 生成的 thread_title/thread_description/thread_summary/
// thread_title_reconsideration，主动建议流水线的 ambient_suggestion_safety/
// ambient_suggestions，听写清理 dictation_cleanup。用户可见来源（user、
// agent_created_thread、agent_forked_thread、ambient_suggestion_task、
// code_review、conversation_digest、implement_todo、automation、
// automated_review、conversational_onboarding、inline_edit 等——与 GUI
// 任务列表的可见性白名单同口径）一律不进表，保持用户流量。
// 判定顺序：先解析 metadata（请求头优先，其次 body 的
// client_metadata["x-codex-turn-metadata"]——codex 两处放的是同一份 JSON），
// 再看两个专用头。request_kind ∈ {turn, compaction} 或完全无标记 = 用户流量，
// 行为与今天完全一致；头缺失或 JSON 解析失败一律按用户流量处理——宁可漏判
// 一个后台请求，也绝不错杀真实用户流量。
const CODEX_BACKGROUND_REQUEST_KINDS = new Set(["memory", "prewarm"]);
const CODEX_BACKGROUND_THREAD_SOURCES = new Set([
  "memory_consolidation",
  "guardian_review",
  "guardian_classifier",
  "thread_title",
  "thread_description",
  "thread_summary",
  "thread_title_reconsideration",
  "ambient_suggestion_safety",
  "ambient_suggestions",
  "dictation_cleanup",
]);

function codexTurnMetadata(req, body) {
  const candidates = [req.headers["x-codex-turn-metadata"], body?.client_metadata?.["x-codex-turn-metadata"]];
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw === "") continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // 坏 JSON 视为无标记：继续看下一个候选，最终回落用户流量
    }
  }
  return null;
}

// 专用头的存在性/真值判定。值恒为字符串（Node 已小写化头名）；空串视为
// 缺失，"false"/"0" 视为假，与 turn-metadata 的解析失败口径一致（宁漏勿杀）。
function headerMarkedTrue(value) {
  if (typeof value !== "string") return false;
  const v = value.trim().toLowerCase();
  return v !== "" && v !== "false" && v !== "0";
}

export function isCodexBackgroundRequest(req, body) {
  const metadata = codexTurnMetadata(req, body);
  if (metadata) {
    const kind = typeof metadata.request_kind === "string" ? metadata.request_kind.toLowerCase().trim() : "";
    if (CODEX_BACKGROUND_REQUEST_KINDS.has(kind)) return true;
    const source = typeof metadata.thread_source === "string" ? metadata.thread_source.toLowerCase().trim() : "";
    if (CODEX_BACKGROUND_THREAD_SOURCES.has(source)) return true;
    // turn_trigger 与 thread_source 同源同值（GUI 建线程与发 turn 时各传
    // 一次），任一通道缺失时另一个兜底。
    const trigger = typeof metadata.turn_trigger === "string" ? metadata.turn_trigger.toLowerCase().trim() : "";
    if (CODEX_BACKGROUND_THREAD_SOURCES.has(trigger)) return true;
  }
  if (headerMarkedTrue(req.headers["x-openai-subagent"])) return true;
  if (headerMarkedTrue(req.headers["x-openai-memgen-request"])) return true;
  return false;
}

// URL 段前缀声明的端点身份（`/openai/<agent>~<provider>/`，语法见 openai-path）。
// 走与 x-agent-id 完全同一条白名单规则：未知值视为配置错误或非授权客户端拼出来的
// 路径，忽略之、回落 UA 与兜底，绝不让幽灵端点 id 进 journal / 面板分桶 / 链路由。
function prefixedAgentId(agentHint) {
  if (typeof agentHint !== "string") return null;
  const id = agentHint.toLowerCase().trim();
  return KNOWN_AGENT_IDS.has(id) ? id : null;
}

// opencode 客户端不带 x-agent-id，用 UA 识别归到 opencode 栏，避免降级为
// 无归属。kimi 同理：launcher 经 KIMI_CODE_CUSTOM_HEADERS
// env 注入 x-agent-id: kimi —— 身份只能走 env，不能写进 config.toml，
// 因为 config 的 customHeaders 会覆盖 env 同名头，UA 识别降级为未走 launcher
// 直连时的防线——不识别的话 kimi 的链式路由（自动路由 auto）没有端点链可用、
// 直接 404。codex 同理：launcher 经 codex-merge-config 的
// http_headers 注入 x-agent-id: codex，UA 识别（codex_cli_rs / codex-tui）是未走
// launcher 直连时的防线。与 anthropicAgentIdFrom 的 UA 口径保持一致。
//
// 优先级：显式 x-agent-id > URL 段前缀 > UA 嗅探 > 无归属（null）。前缀压在 UA 之前，
// 因为它是 merge 模块自己写进客户端配置的确定事实，而 UA 只是启发式——Qoder 的 UA
// 不含任何自家标识，这条通道不认前缀就永远认不出它。
//
// 四通道全落空时返回 null（不再兜底成 zcode）：未知来源的请求照常服务，
// 但归属为 null → 不进任何端点桶、不出现在看板与统计页的端点维度
// （「未知来源不显示」），journal 仍留一行 agentId: null 的审计账。
// 历史语义（兜底 zcode）已废弃：它把探针、手工脚本、未接入客户端的流量
// 全部记进真实端点 ZCode 名下，污染其指标、稳定性与链路由，且因为 zcode
// 是聚合桶（无实例行、journal 不记 UA）事后无法追查来源——08-25 Pi、09-08
// Qoder、09-19 裸 HTTP 探针三次事故都是同一条兜底造成的。
function openaiAgentIdFrom(headers, agentHint = null) {
  const explicit = explicitAgentId(headers);
  if (explicit) return explicit;
  const prefixed = prefixedAgentId(agentHint);
  if (prefixed) return prefixed;
  const ua = (headers["user-agent"] || "").toLowerCase();
  if (ua.includes("opencode")) return "opencode";
  if (ua.includes("kimi-code") || ua.includes("kimi/")) return "kimi";
  if (ua.includes("qoder")) return "qoder";
  if (ua.includes("codex_cli_rs") || ua.includes("codex-tui")) return "codex";
  if (ua.includes("grok-cli/")) return "grok";
  // WorkBuddy 的主通道是 URL 段前缀（它的自定义模型 url 由本仓写手写成
  // `/openai/workbuddy~<渠道>/v1`，GUI 双击也走同一条），UA 只是兜底：内置的
  // CodeBuddy CLI 在发自定义模型请求前会 `delete user-agent`，这一档只对没走
  // 托管配置的探针/旧版本有意义。
  if (ua.includes("workbuddy")) return "workbuddy";
  return null;
}

// 只有 grok 的 ChatCompletionChunk 结构体把 id/created/model 当必填，缺一个
// 就整轮中止且 is_retryable=false（会话在 /new 之前都是死的）。其他客户端
// （kimi/opencode/pi/codex/claude/dsh）要么自己解析时逐字段容错读取，
// 要么走 responses/anthropic 通道由中继重排，都不受影响——所以信封修复
// 只对 grok 开，别家字节级原样透传。返回 null 表示不开。
function chunkEnvelopeRepairFor(agentId, model) {
  if (agentId !== "grok") return null;
  return { model: typeof model === "string" ? model : "" };
}

// 归属四通道全落空的请求：这是它唯一的观测面。没有这行日志，一次新的归属
// 断档（客户端改了 UA、新增了我们的写手还没覆盖的调用路径、agent 手工跑探针）
// 只能像 09-19 那次一样靠人肉从客户端侧日志反挖。deps.logger 由宿主注入，
// 缺失（单测哑 logger）时是 no-op。
function logUnattributedRequest(deps, surface, req, model) {
  const ua = req.headers["user-agent"] || "";
  deps.logger?.warn?.(
    `unattributed ${surface} request served without endpoint identity ` +
    `(model="${typeof model === "string" ? model : ""}", UA="${ua}"): not counted on any endpoint card`,
  );
}

// Anthropic-native clients don't send x-agent-id, so we sniff the UA for
// metrics routing and chain (自动路由) lookup. Returns null when unknown.
// A whitelisted explicit header still wins, keeping both paths' attribution
// rules symmetric.
function anthropicAgentIdFrom(headers) {
  const explicit = explicitAgentId(headers);
  if (explicit) return explicit;
  const ua = (headers["user-agent"] || "").toLowerCase();
  if (ua.includes("opencode")) return "opencode";
  if (ua.includes("kimi-code") || ua.includes("kimi/")) return "kimi";
  if (ua.includes("qoder")) return "qoder";
  if (ua.includes("claude") || ua.includes("anthropic")) return "claude";
  return null;
}

// Claude 的非流式请求 = 引擎内部噪声，不是用户对话流量。调查现场
// （2026-10-01）：桌面端挂机/后台期间持续发 4-token 非流式内部请求
// （journal 实测成对 prompt 9555/524，间隔 2-3 分钟一轮），另有 30k-50k
// prompt / 100-400 completion 的摘要器请求——它们流经常驻 relay 落进桌面
// 成员实例桶的 last-18 滑窗，把速率/缓存率的可测量样本挤出去、缓存率按
// cached=0/prompt>0 打到 0，切回前台时四宫格「生成速度」「缓存命中率」
// 两格消失。判定必须在请求起点可得，而流式标志就是那条线：Claude 客户端
// 的用户轮永远流式（/v1/messages 上 5 周 journal 跨全部非流 claude 行
// 2627 条零缓存命中、零桌面成员真实轮——真轮 prompt 80k 缓存率 97%），
// agentId=claude 且 stream!==true 即后台。非 claude 端点不受判定影响
//（opencode/pi/zcode 的非流式语义与 claude 无关，照常记账）。
// 命中后与 codex 分类器同一处置：meta.background=true，记账层（agent-metrics
// trackAggregateRequest）隔离样本窗/TTFT/模型徽章/稳定性/故障闩锁，journal
// 照落账但不再携带实例身份。宁可不判，判错线只可能在「用户确实发了非流式
// claude 轮」——journal 全量反查没有任何一条这种行，故取非判错风险。
function isClaudeBackgroundMessagesRequest(agentId, body) {
  return agentId === "claude" && body?.stream !== true;
}
export { isClaudeBackgroundMessagesRequest };

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

function isLoopback(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          reject(new BodyTooLargeError());
        }
        chunk.fill(0);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// Anthropic-shaped usage -> the OpenAI shape the aggregate tracker reads
// (agent-metrics only looks at prompt_tokens/completion_tokens and the
// cached fallback chain ending in cached_tokens). Mirrors the mapping the
// streaming path already does in stream-pipe.mjs onTerminalResult.
export function anthropicUsageToOpenAI(usage) {
  if (!usage || typeof usage !== "object") return usage;
  const mapped = {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
  };
  if (usage.cache_read_input_tokens !== undefined) mapped.cached_tokens = usage.cache_read_input_tokens;
  return mapped;
}

// 渠道限定模型 slug（<channelId>~<modelId>，channel-model-slug.mjs）入口剥离：
// codex 的模型目录把渠道编码进 slug（它的选择器是全局扁平命名空间、provider
// 只是全局单选，渠道信息没有别的载体）。命中已知渠道时改写路由路径段与模型
// 名——选模型即选渠道，URL 段 provider 退化为未编码模型的回落渠道。剥离发生
// 在入口，翻译、effort 注入、chain/pool 扇出、journal/stats 全部只见真实渠道
// id 与干净模型名（qoder~ URL 前缀同一纪律）。未命中（裸模型 id、未知渠道、
// store 暂不可读）返回 null，调用侧原样继续，行为与今天完全一致。
//
// 身份前缀必须随改写一起保留：workbuddy 这种端点的模型 id 天生带渠道
// （`<channelId>~<modelId>`），客户端配置的 URL 段也天生带 `<agent>~` 前缀。
// 若在此把前缀丢掉，下游 parseOpenAIPath 拿到的 agentHint 就是 null，归属只剩
// UA 一档——而该客户端发请求前会删 user-agent，结果必然是 agentId: null（看板
// 恒 0 请求、统计页无端点行）。所以段一律是 `<agentHint>~<channelId>`（无前缀
// 时退化为裸 channelId），providerId 仍交给下游 parser 剥离。
function resolveChannelModelSlug(path, body, deps) {
  if (typeof body?.model !== "string" || !body.model.includes(CHANNEL_MODEL_SEPARATOR)) return null;
  const loaded = deps.loadStore?.();
  if (!loaded?.ok) return null;
  const hit = unpackChannelModelSlug(body.model, loaded.store);
  if (!hit) return null;
  const parsed = parseOpenAIPath(path);
  if (!parsed.ok) return null;
  const segment = parsed.agentHint === null
    ? hit.channelId
    : `${parsed.agentHint}${AGENT_SEGMENT_SEPARATOR}${hit.channelId}`;
  return { path: buildOpenAIPath(segment, parsed.subpath), body: { ...body, model: hit.modelId } };
}

// 聚合入口段（AGGREGATE_ENTRY_SEGMENT，"auto"）的裸模型分派。该段是聚合供应商
// 的固定地址（写入侧 deriveCodexAggregateChannel），slug 剥离与 auto/虚拟模型
// 拦截各有既有位置，本函数只补最后一格：裸模型名在可见渠道里做精确匹配——
// 唯一命中即改写路由段（归属与生成门随之落真实渠道，身份前缀同 slug 改写纪律
// 保留），歧义与无命中明确报错，绝不回落到无关渠道。渠道/号池撞名 auto 时
// 整体退场（写入侧同判据回落链头段），该段保持经典/号池语义。
// 返回 { path }（改写）/ { status, body }（终局错误，调用侧在 tracker 就位后
// 发出，失败计数口径与经典路径一致）/ null（不介入）。
function resolveAggregateBareModel(path, body, deps) {
  const parsed = parseOpenAIPath(path);
  if (!parsed.ok || parsed.providerId !== AGGREGATE_ENTRY_SEGMENT) return null;
  const model = body?.model;
  if (typeof model !== "string" || model.length === 0 || model.includes(CHANNEL_MODEL_SEPARATOR)) return null;
  // auto/虚拟模型是链规划的触发词，拦截位在下游，这里不碰。
  if (model === AUTO_MODEL) return null;
  const loaded = deps.loadStore?.();
  if (!loaded?.ok) return null;
  const store = loaded.store;
  if (store?.providers?.[AGGREGATE_ENTRY_SEGMENT] !== undefined || resolvePool(store, AGGREGATE_ENTRY_SEGMENT)) return null;
  if (resolveVirtualModelEntry(store, model)) return null;
  const hits = [];
  for (const [channelId, channel] of Object.entries(deriveVisibleChannels(store))) {
    if (channel?.models?.[model] !== undefined) hits.push(channelId);
  }
  if (hits.length === 1) {
    const segment = parsed.agentHint === null
      ? hits[0]
      : `${parsed.agentHint}${AGENT_SEGMENT_SEPARATOR}${hits[0]}`;
    return { path: buildOpenAIPath(segment, parsed.subpath) };
  }
  if (hits.length === 0) {
    return { status: 404, body: openAIError("not_found_error", `model "${model}" is not offered by any channel`) };
  }
  return {
    status: 400,
    body: openAIError(
      "invalid_request_error",
      `model "${model}" is offered by multiple channels (${hits.join(", ")}); use a channel-qualified model name`,
    ),
  };
}

// Derive the /api/internal/agents-activity snapshot rows from a getAgentsStatus
// result. Aggregate endpoints contribute one (instanceId: null) row from their
// 全局汇总 session plus one row per instance bucket; the per-session endpoint
// (claude) contributes one row per live launch session — one row per stream
// identity the collector's activity frames may carry.
export function agentsActivitySnapshotFromAgents(agents) {
  const at = Date.now();
  const rows = [];
  for (const agent of agents ?? []) {
    if (!agent || typeof agent.id !== "string") continue;
    if (agent.sessionMode === "per_session") {
      for (const s of agent.sessions ?? []) {
        rows.push({ endpointId: agent.id, instanceId: s.id ?? null, activeRequests: Number(s.activeRequests) || 0, at });
      }
      continue;
    }
    const aggregate = Array.isArray(agent.sessions) ? agent.sessions[0] : null;
    rows.push({ endpointId: agent.id, instanceId: null, activeRequests: Number(aggregate?.activeRequests) || 0, at });
    for (const inst of agent.instances ?? []) {
      rows.push({ endpointId: agent.id, instanceId: inst.id ?? null, activeRequests: Number(inst.activeRequests) || 0, at });
    }
  }
  return rows;
}

export function createOpenAIRelayServer(deps) {
  const handler = createOpenAIHandler(deps);
  const anthropicHandler = createHandler(deps);

  const server = createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, openAIError("permission_error", "this relay only serves loopback clients"));
      return;
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;

    if (path === "/api/hello" && (req.method === "HEAD" || req.method === "GET")) {
      res.writeHead(200, { "content-length": 0 });
      res.end();
      return;
    }

    // Internal loopback telemetry query for the standalone control panel
    // (panel-host.mjs on 47820). Lets a decoupled panel PULL this relay's
    // authoritative live agent metrics cross-process. Loopback-only (already
    // enforced above) and guarded by the same pi-relay-token the relay uses
    // elsewhere — so a foreign loopback client can't read telemetry without
    // the token that lives only in %LOCALAPPDATA%\Anyswitch.
    if (path === "/api/internal/agents" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      if (!deps.metricsCollector) {
        sendJson(res, 200, { ok: true, agents: [] });
        return;
      }
      try {
        const agents = await deps.metricsCollector.getAgentsStatus();
        sendJson(res, 200, { ok: true, agents });
      } catch (err) {
        sendJson(res, 500, openAIError("api_error", `failed to get agent metrics: ${err.message}`));
      }
      return;
    }

    // Internal loopback activity feed for the standalone control panel: one
    // snapshot frame with every currently-known (endpointId, instanceId) row's
    // in-flight count, then an absolute-state data frame on each 0↔N
    // transition published by the metrics collector (agent-metrics.mjs
    // onActivity). Same guard rail as /api/internal/agents: loopback-only plus
    // the pi-relay-token that lives only in %LOCALAPPDATA%\Anyswitch.
    if (path === "/api/internal/agents-activity" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      const instances = [];
      if (deps.metricsCollector?.getAgentsStatus) {
        try {
          const agents = await deps.metricsCollector.getAgentsStatus();
          instances.push(...agentsActivitySnapshotFromAgents(agents));
        } catch {
          // A snapshot build failure must not kill the stream — clients learn
          // the state from the activity frames that follow.
        }
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      // Immediate flush so the subscription itself is visible (see
      // /api/internal/logs).
      if (typeof res.flushHeaders === "function") res.flushHeaders();
      const writeFrame = (frame) => {
        try {
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
        } catch {
          // socket gone; the close path below unsubscribes
        }
      };
      writeFrame({ type: "snapshot", instances });
      const listener = (frame) => writeFrame(frame);
      const unsubscribe = typeof deps.metricsCollector?.onActivity === "function"
        ? deps.metricsCollector.onActivity(listener)
        : () => {};
      // 15s comment-line heartbeat keeps proxies and idling SSE clients from
      // reaping an otherwise quiet connection (same practice as
      // terminal-host.mjs streams).
      const heartbeat = setInterval(() => {
        try {
          res.write(": keep-alive\n\n");
        } catch {
          /* close path cleans up */
        }
      }, 15000);
      let cleaned = false;
      const close = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        try { unsubscribe?.(); } catch { /* never block socket teardown */ }
      };
      req.on("close", close);
      req.on("error", close);
      return;
    }

    // Internal loopback terminal-attribution feed for the standalone control
    // panel (47820): live agent client pids with their ancestor chains, so the
    // panel can attribute a virtual-terminal session (whose shell pid rides
    // the terminal-host snapshot) to the agent running inside it. Same guard
    // rail as /api/internal/agents: loopback + pi-relay-token.
    // codexSessions rides along because codex's instance identity is
    // session-granular (codex-sess-<id> rows — process granularity does not
    // hold for it, see the note above codexSessionInstanceId): the panel's
    // pid-shaped join can never bind codex, so it bridges through these
    // session metas (row-id-shaped here with the same shaper the request
    // path uses, cwd + lastActive + originator for surface filtering). Served
    // from the collector's 15s per-endpoint session cache — never a fresh scan
    // per poll. Absent getter or scan failure yields an empty list; the bridge
    // then degrades to unbound sessions of that endpoint.
    // opencodeSessions is the same bridge for opencode, whose rows are
    // opencode-sess-<session id> for the identical reason (one resident
    // `serve --service` carries every TUI's traffic, so no pid-shaped row can
    // name the session that sent a request).
    // zcodeSessions 同理（zcode-sess-<id> 行；桌面端 utility 进程跨会话共享
    // 连接池）。特有的坑：扫描出的 meta.id 带 sess_/subagent_agent_ 内部前缀、
    // 请求头里的值已剥——toRowId 先做同款剥除（zcodeSessionRowIdForJoin），
    // join 两端才同源。
    if (path === "/api/internal/detected-processes" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      if (!deps.metricsCollector?.getDetectedClientProcesses) {
        sendJson(res, 200, { ok: true, processes: [] });
        return;
      }
      try {
        const processes = deps.metricsCollector.getDetectedClientProcesses();
        let codexSessions = [];
        if (typeof deps.metricsCollector.getCodexSessionsForTerminalJoin === "function") {
          codexSessions = sessionJoinRows(
            await deps.metricsCollector.getCodexSessionsForTerminalJoin(),
            (id) => sessionRowId(CODEX_SESSION_PREFIX, id),
          );
        }
        let opencodeSessions = [];
        if (typeof deps.metricsCollector.getOpencodeSessionsForTerminalJoin === "function") {
          opencodeSessions = sessionJoinRows(
            await deps.metricsCollector.getOpencodeSessionsForTerminalJoin(),
            (id) => sessionRowId(OPENCODE_SESSION_PREFIX, id),
          );
        }
        let workbuddySessions = [];
        if (typeof deps.metricsCollector.getWorkbuddySessionsForTerminalJoin === "function") {
          workbuddySessions = workbuddySessionJoinRows(
            await deps.metricsCollector.getWorkbuddySessionsForTerminalJoin(),
            (id) => sessionRowId(WORKBUDDY_SESSION_PREFIX, id),
          );
        }
        let zcodeSessions = [];
        if (typeof deps.metricsCollector.getZcodeSessionsForTerminalJoin === "function") {
          const liveRowIds = typeof deps.metricsCollector.getZcodeLiveRowIds === "function"
            ? deps.metricsCollector.getZcodeLiveRowIds() : null;
          zcodeSessions = sessionJoinRows(
            await deps.metricsCollector.getZcodeSessionsForTerminalJoin(),
            zcodeSessionRowIdForJoin,
            liveRowIds,
          );
        }
        sendJson(res, 200, { ok: true, processes, codexSessions, opencodeSessions, workbuddySessions, zcodeSessions });
      } catch (err) {
        sendJson(res, 500, openAIError("api_error", `failed to get detected client processes: ${err.message}`));
      }
      return;
    }

    if (path === "/api/internal/model-stability" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      if (!deps.metricsCollector?.getModelStability) {
        sendJson(res, 200, { ok: true, window: "8h", buckets: 48, models: [] });
        return;
      }
      try {
        const snap = deps.metricsCollector.getModelStability();
        sendJson(res, 200, { ok: true, ...snap });
      } catch (err) {
        sendJson(res, 500, openAIError("api_error", `failed to get model stability: ${err.message}`));
      }
      return;
    }

    // Internal loopback route-chain runtime query for the standalone control
    // panel (47820 → /panel/api/route-chain/runtime). The chain backoff state
    // lives in this process's handler closures — one chainState per protocol
    // frontend (openai / anthropic) — so the payload merges both
    // snapshots, keeping the newest record (max since) per endpoint
    // (see buildChainRuntime). Per-launch relay processes (claude/kimi) keep
    // their own state in THEIR closures; their session reporters piggyback a
    // chainRuntime dump on every session-report POST, and the collector
    // surfaces the latest per session (getReportedChainRuntime) so the merge
    // below covers per-launch chain positions too. Same guard rail as
    // /api/internal/agents: loopback + pi-relay-token.
    if (path === "/api/internal/route-chain-runtime" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      try {
        const loaded = deps.loadStore();
        const store = loaded?.ok ? loaded.store : null;
        // Enriched snapshots: sticky/backoff positions + per-startup node
        // outcomes (the lamp column) per protocol handler's chainState, plus
        // the per-launch dumps reported via session reports.
        const snapshots = [handler.chainState, anthropicHandler.chainState]
          .filter(Boolean)
          .map((state) => ({ positions: state.snapshot(), nodes: state.nodeStats() }));
        snapshots.push(...(deps.metricsCollector?.getReportedChainRuntime?.() ?? []));
        sendJson(res, 200, { ok: true, ...buildChainRuntime(store, snapshots) });
      } catch (err) {
        sendJson(res, 500, openAIError("api_error", `failed to get route-chain runtime: ${err.message}`));
      }
      return;
    }

    // Internal loopback log stream for the standalone control panel
    // (panel-host.mjs on 47820). The panel page's 实时输出 window subscribes
    // to its own process's logger — after the panel/relay process split that
    // bus does not carry relay-side entries (keep-alive retries, faults),
    // so the panel-host proxies this endpoint and merges both streams.
    // Same guard rail as /api/internal/agents: loopback-only plus the
    // pi-relay-token that lives only in %LOCALAPPDATA%\Anyswitch.
    if (path === "/api/internal/logs" && req.method === "GET") {
      const authHeader = req.headers["authorization"];
      const token = authHeader?.replace(/^Bearer\s+/i, "");
      if (!token || !relayTokenAccepted(deps, token)) {
        sendJson(res, 401, openAIError("authentication_error", "invalid relay token"));
        return;
      }
      if (!deps.logger?.subscribe) {
        sendJson(res, 200, { ok: true });
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      // Live mode writes nothing until the next entry; without an explicit
      // flush the headers sit unsent and SSE clients (undici fetch, 300s
      // headers timeout) hang on connect. flushHeaders() makes the
      // subscription itself visible immediately.
      if (typeof res.flushHeaders === "function") res.flushHeaders();
      // The panel-host's log bridge reconnects after every relay restart;
      // replaying history there would duplicate entries it already bridged
      // into the panel bus. ?live=1 skips the replay and streams only
      // entries logged after this subscription.
      const liveOnly = url.searchParams.get("live") === "1";
      if (!liveOnly) {
        for (const entry of deps.logger.getHistory()) {
          res.write(`data: ${JSON.stringify(entry)}\n\n`);
        }
      }
      const unsubscribe = deps.logger.subscribe((entry) => {
        try {
          res.write(`data: ${JSON.stringify(entry)}\n\n`);
        } catch {
          // socket gone; unsubscribe happens on close below
        }
      });
      req.on("close", unsubscribe);
      req.on("error", unsubscribe);
      return;
    }

    // GET / — root endpoint liveness probe. Return a minimal JSON body so
    // connectivity checks see a reachable API. The self-health fields ride along
    // because this route is the only surface an OUTSIDE observer can ask: it is
    // what the panel and the watchdog poll, and without them neither can tell a
    // relay that serves from one that merely listens.
    if ((path === "/" || path === "/v1") && (req.method === "GET" || req.method === "HEAD")) {
      const health = deps.serviceHealth?.snapshot?.() ?? {};
      sendJson(res, 200, {
        status: "ok",
        service: "anyswitch-relay",
        degraded: health.degraded === true,
        consecutiveFailures: health.consecutiveFailures ?? 0,
        lastFailureKind: health.lastFailureKind ?? null,
      });
      return;
    }

    // WebSocket upgrade requests: return 404 so clients fall back to HTTP
    // transport. We don't support WebSocket natively.
    if (req.headers["upgrade"]?.toLowerCase() === "websocket") {
      sendJson(res, 404, openAIError("not_found_error", "WebSocket transport is not supported; use HTTP"));
      return;
    }

    // In-process control panel. Same server, same loopback binding, same token
    // realm as the relay — mounted on a /panel prefix that cannot collide with
    // the /openai/... and /api/hello routes. Only wired when a panelRouter is
    // injected (resident host); the classic per-launch path leaves it unset.
    if (path.startsWith("/panel") && deps.panelRouter) {
      return deps.panelRouter.handle(req, res);
    }

    try {
      const modelsMatch = path.match(/^\/openai\/[^/]+\/v1\/models$/);
      if (modelsMatch && req.method === "GET") {
        // agentHint 缺省（路径本身不合法）时退回原口径，错误由 handler 报。
        const parsed = parseOpenAIPath(path);
        const result = await handler.handleModels(path, req.headers, openaiAgentIdFrom(req.headers, parsed.agentHint));
        sendJson(res, result.status, result.body);
        return;
      }

      const chatMatch = path.match(/^\/openai\/([^/]+)\/v1\/chat\/completions$/);
      if (chatMatch && req.method === "POST") {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, 400, openAIError("invalid_request_error", "request body is not valid JSON"));
          return;
        }
        // 渠道限定模型 slug（<channelId>~<modelId>）入口剥离：命中已知渠道时
        // 路由渠道与模型名在此改写，下游全部只见真实渠道 id 与干净模型名。
        const slugRewrite = resolveChannelModelSlug(path, body, deps);
        // 聚合段裸模型分派（同 slug 的入口改写纪律）：唯一命中在 tracker 开口
        // 前落进 routePath；歧义/无命中的终局错误延到链规划之后、tracker 就位
        // 再发。
        const aggregate = slugRewrite === null ? resolveAggregateBareModel(path, body, deps) : null;
        const routePath = aggregate?.path ?? slugRewrite?.path ?? path;
        if (slugRewrite) body = slugRewrite.body;
        // URL 段可能带 `<agent>~` 身份前缀（见 openai-path）。这里解析一次：
        // agentHint 供归属用，providerId 必须是剥离前缀后的真实渠道 id——直接把
        // chatMatch[1] 那个原样段塞进 tracker，journal/stats 会落下
        // 「qoder~north-main」这种 store 里不存在的幽灵渠道。解析失败（非法编码）
        // 时保留原段，错误形状由 handler 的同一 parser 负责报出。
        const parsedRoute = parseOpenAIPath(routePath);
        const openaiAgentId = openaiAgentIdFrom(req.headers, parsedRoute.agentHint);
        if (openaiAgentId === null) logUnattributedRequest(deps, "openai chat", req, body?.model);
        // 提交窗在途桥（2026-11-17）：连接属主 pid 随 meta 捎带给 collector 的
        // per-pid 在途计数（与 wbClientPid 同款通道）。无会话头端点的请求起手
        // netstat 未命中时只落聚合桶、终端实例行 count=0——这一笔让终端杀前判据
        // 仍看得到「这个 CLI 有请求没回」。查不出不捎带，collector 侧走迟到绑定
        // 补记；background 与 <agent>-sess- 身份由 collector 侧排除。同一 socket
        // 只反查一次：身份合成的兜底档复用这笔（preSocketPid）。
        const requestClientPid = openaiAgentId === null ? null : socketFallbackClientPid(req, openaiAgentId, deps);
        // 无归属的请求连实例身份也不携带：journal 行与桶都不该留半个身份。
        const requestInstanceId = openaiAgentId === null ? null : instanceIdForRequest(req, openaiAgentId, deps, requestClientPid);
        // WB 头通道身份是会话粒度（x-conversation-id），解析不出属主 pid；子代理
        // 会话行注册表永远缺席，徽标与存活判定都靠「扛流量的引擎 pid」锚。头通
        // 道命中与否都反查一次连接属主并随 meta 捎带（socket 兜底形身份与它同
        // 值，无冲突）；查不出（netstat 未命中）不捎带，collector 侧按无锚处理。
        const wbClientPid = openaiAgentId === "workbuddy" ? requestClientPid : null;
        const tracker = deps.metricsCollector?.startRequest({
          providerId: parsedRoute.ok ? parsedRoute.providerId : chatMatch[1],
          model: body?.model,
          userAgent: req.headers["user-agent"],
          agentId: openaiAgentId,
          instanceId: requestInstanceId,
          surfacePid: zcodeSurfacePidForRequest(req, requestInstanceId, deps),
          workbuddyClientPid: wbClientPid ?? undefined,
          clientPid: requestClientPid ?? undefined,
          stream: body.stream === true,
          path: "openai",
        });
        bindLateSocketInstance(req, openaiAgentId, deps, tracker, {
          explicitId: requestInstanceId,
        });

        const abortController = new AbortController();
        const onResAborted = () => {
          // res "close" (not req — see pipeGuardedStream in stream-pipe.mjs)
          // so mid-response client
          // disconnects actually reach this handler on Node >= 16. The fault
          // latch defers to recordEnd ordering: an abort must not be
          // overwritten by a later fault-only recordEnd, and vice versa —
          // first writer wins, both paths are terminal.
          if (!res.writableEnded) {
            abortController.abort();
            tracker?.recordEnd({ aborted: true });
          }
        };
        res.on("close", onResAborted);

        try {
          // Chain routing (自动路由): body.model === "auto" walks the
          // requesting agent's route chain. It takes priority over pool
          // routing because "auto" is a virtual model no real channel (and
          // therefore no pool member catalog) carries. Returns null when the
          // model is not "auto" or the agent has no chain.
          const chainPlan = await handler.planChainChatCompletions(routePath, req.headers, body, openaiAgentId, requestInstanceId);
          if (chainPlan !== null && !chainPlan.ok) {
            tracker?.recordEnd({ status: chainPlan.status, error: { status: chainPlan.status, message: chainPlan.body?.error?.message || "Error" } });
            sendJson(res, chainPlan.status, chainPlan.body);
            return;
          }

          // Pool routing: when the URL segment names a pool, the
          // request fans out across the pool's candidate members (sticky
          // member first, then pool order). planPoolChatCompletions returns
          // null for plain provider ids — those take the classic path below
          // untouched.
          const poolPlan = chainPlan === null
            ? await handler.planPoolChatCompletions(routePath, req.headers, body, requestInstanceId)
            : null;
          if (poolPlan !== null && !poolPlan.ok) {
            tracker?.recordEnd({ status: poolPlan.status, error: { status: poolPlan.status, message: poolPlan.body?.error?.message || "Error" } });
            sendJson(res, poolPlan.status, poolPlan.body);
            return;
          }

          // Chains and pools share the flat per-member call plan shape
          // ({ members, noteSuccess }), so the fan-out below consumes either.
          const memberPlan = chainPlan ?? poolPlan;
          const planLabel = chainPlan ? `chain for "${chainPlan.agentId}"` : `pool "${poolPlan?.poolId}"`;
          // Failover semantics differ by plan kind: chain plans treat an
          // upstream 404 as a node-level failure (the node cannot serve its
          // bound model), pool plans keep 404 request-shaped (passthrough).
          const isFailoverStatus = chainPlan ? isChainFailoverStatus : isPoolFailoverStatus;
          // Auto-route stats attribution: journal/stability rows land on the
          // node that actually serves the request (node + bound model) so the
          // virtual model "auto" never becomes an independent stats entry.
          // Pool plans keep their pool-level attribution (no resolver).
          if (chainPlan) tracker?.setAttributeResolver?.((memberId) => chainPlan.attributeOf?.(memberId) ?? null);

          // 聚合段裸模型的终局错误（歧义/无命中）：tracker 已就位，计数口径
          // 与经典路径的 4xx 一致。与 memberPlan 互斥——裸模型名既不是 auto/
          // 虚拟模型，聚合段也不是号池。
          if (aggregate?.status) {
            tracker?.recordEnd({ status: aggregate.status, error: { status: aggregate.status, message: aggregate.body?.error?.message || "Error" } });
            sendJson(res, aggregate.status, aggregate.body);
            return;
          }

          if (body.stream === true) {
            await runStreamWithKeepAlive(res, openAIStreamChannel({
              res,
              tracker,
              abortController,
              deps,
              agentId: openaiAgentId,
              fillChunkEnvelope: chunkEnvelopeRepairFor(openaiAgentId, body?.model),
              // The keep-alive resume rebuilds from this body through
              // overrideBody, which deliberately skips the handler's
              // input-body plumbing — so the developer→system relabel must
              // land here as well, or a truncated turn's resume would put the
              // role back on the wire.
              originalBody: normalizeDeveloperRole(body),
              ...(memberPlan
                ? {
                    // One callable per candidate member; the keep-alive loop
                    // gives each member its own retry budget and only the last
                    // member's failure goes terminal. The failover class comes
                    // from the plan kind (chain: any 4xx, pool:
                    // isPoolFailoverStatus); a committed stream never switches
                    // members.
                    callUpstreams: memberPlan.members.map((member) => ({
                      memberId: member.memberId,
                      model: member.model,
                      memberNoun: member.memberNoun,
                      call: (options) => member.call({ signal: abortController.signal, ...options }),
                    })),
                    shouldFailover: (result) => isFailoverStatus(result.status),
                    onMemberSuccess: (member) => memberPlan.noteSuccess(member.memberId, tracker?.ttftMs?.()),
                    // 成员一次请求彻底失败就计一次（降级门控的计数来源），
                    // 与是否被越过无关——末位成员此前从不计数。
                    onMemberFault: (member) => memberPlan.noteFailure?.(member.memberId),
                    onMemberBegin: (member) => memberPlan.beginMember?.(member.memberId),
                    onMemberEnd: (member) => memberPlan.endMember?.(member.memberId),
                  }
                : {
                    callUpstream: (options = {}) => handler.handleChatCompletions(routePath, req.headers, body, { signal: abortController.signal, ...options }),
                  }),
            }));
            return;
          }

          let result;
          let attemptedMembers = 0;
          if (memberPlan) {
            // Non-streaming pool/chain request: one attempt per member (no
            // keep-alive, same as the classic path), failing over on
            // plan-kind channel-level faults (chain: any 4xx, pool:
            // isPoolFailoverStatus). The client receives the LAST member's
            // error when all fail.
            for (let index = 0; index < memberPlan.members.length; index += 1) {
              const member = memberPlan.members[index];
              tracker?.setCurrentMember?.(member.memberId);
              attemptedMembers += 1;
              memberPlan.beginMember?.(member.memberId);
              try {
                result = await member.call({ signal: abortController.signal });
                if (result.status < 400) {
                  memberPlan.noteSuccess(member.memberId, tracker?.ttftMs?.());
                  break;
                }
                const isLastMember = index === memberPlan.members.length - 1;
                if (!isFailoverStatus(result.status)) break;
                // 渠道级故障：这一家本次请求彻底失败，计入降级门控——哪怕它
                // 就是最后一员（此前末位直接 break，永远不计数）。
                memberPlan.noteFailure?.(member.memberId);
                if (isLastMember) break;
                tracker?.recordRetry?.({ reason: `upstream_${result.status}`, memberId: member.memberId, usage: result.body?.usage });
              } finally {
                memberPlan.endMember?.(member.memberId);
              }
            }
            // 结局收口（方案甲·按请求收口）：非流式 failover 的中途行不再逐条
            // 打，请求终结时按结局留唯一一条——恢复带接力链与末位成员身份，
            // 全灭带链与末位状态；首试即过（单成员）保持零行。tracker 的逐次
            // 计数不受影响。
            if (attemptedMembers > 1) {
              const chain = memberPlan.members.slice(0, attemptedMembers).map((m) => m.memberId).join("→");
              if (result.status < 400) {
                deps.logger?.info?.(`${planLabel}: recovered after failover ${chain}${logIdentitySegment(memberPlan.members[attemptedMembers - 1], { originalBody: body })}`);
              } else {
                deps.logger?.warn?.(`${planLabel}: failed after failover ${chain} (last: status ${result.status})`);
              }
            }
          } else {
            result = await handler.handleChatCompletions(routePath, req.headers, body, { signal: abortController.signal });
          }
          result = appendFailoverContext(result, attemptedMembers);
          if (result.status >= 400) {
            // Error responses never produce a first token — no recordFirstChunk
            // here, otherwise the failure duration lands in TTFT as a fake
            // healthy-looking first-byte latency.
            tracker?.recordEnd({ status: result.status, error: { status: result.status, message: result.body?.error?.message || "Error" }, usage: result.body?.usage });
          } else {
            // Non-streaming success: do NOT call recordFirstChunk here. The full
            // request duration is the best TTFT proxy available; calling recordFirstChunk
            // right before recordEnd would falsely compress generation duration to 0-1ms
            // and inflate TPS to 2000-5000+ tok/s.
            tracker?.recordEnd({ status: result.status, usage: result.body?.usage });
          }
          sendJson(res, result.status, result.body);
          return;
        } catch (err) {
          if (abortController.signal.aborted) {
            tracker?.recordEnd({ aborted: true });
          } else {
            tracker?.recordEnd({ status: 500, error: { status: 500, message: err.message } });
          }
          throw err;
        } finally {
          res.removeListener("close", onResAborted);
        }
      }

      // ── Responses endpoints (codex) ──────────────────────────────────────
      // codex speaks only the Responses API; every upstream in the store
      // speaks chat/completions, so this block is a thin wiring layer: the
      // request body translates down (responses-translate.mjs), the chat
      // fan-out below is the same planChain/planPool/classic memberPlan
      // pipeline the chat/completions route drives (auth, generation gate and
      // seg parsing ride along unchanged), and the stream translates back up
      // in the responses channel. /v1/responses/compact is codex's remote
      // compaction call — same Responses shape, same pipeline; the regex's
      // optional suffix keeps "compact" out of the provider segment.
      const responsesMatch = path.match(/^\/openai\/([^/]+)\/v1\/responses(?:\/compact)?$/);
      if (responsesMatch && req.method === "POST") {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, 400, openAIError("invalid_request_error", "request body is not valid JSON"));
          return;
        }
        // 渠道限定模型 slug 入口剥离（同 chat/completions 路由）：必须在翻译
        // 之前改写，翻译层、扇出与归属才能全部拿到干净模型名与真实渠道 id。
        const slugRewrite = resolveChannelModelSlug(path, body, deps);
        // 聚合段裸模型分派，同 chat/completions 路由（见彼处注）。
        const aggregate = slugRewrite === null ? resolveAggregateBareModel(path, body, deps) : null;
        const routePath = aggregate?.path ?? slugRewrite?.path ?? path;
        if (slugRewrite) body = slugRewrite.body;
        // URL 段前缀与归属解析同 chat/completions 路由（见上）。codex 恒流式，
        // 翻译后强制 stream:true，上游扇出无条件走流式管线；include_usage 由
        // handler 侧对 stream 请求补齐。
        const parsedRoute = parseOpenAIPath(routePath);
        const openaiAgentId = openaiAgentIdFrom(req.headers, parsedRoute.agentHint);
        if (openaiAgentId === null) logUnattributedRequest(deps, "openai responses", req, body?.model);
        // codex 后台/内部请求（记忆整理、guardian 审批、缓存预热等引擎自发的
        // 模型请求，分类口径见 isCodexBackgroundRequest）在面板上整体隔离：
        // 实例身份三条通道（prompt_cache_key 派生、x-agent-instance 头、
        // socket pid 兜底）显式全部跳过——实例 id 置 null 且迟绑定通道不挂，
        // netstat 快照再新也补不出幻影实例行；background 标记随 meta 传给
        // agent-metrics，失败结算时不上卡片报错面。用户流量
        // （turn/compaction/无标记/解析失败）走原路径，行为与今天完全一致。
        const codexBackground = openaiAgentId === "codex" && isCodexBackgroundRequest(req, body);
        // 用户流量的实例身份优先级不变：prompt_cache_key 派生的会话 id
        // （codex-sess-<会话 id>）> x-agent-instance 头 > socket pid 兜底；
        // 会话 id 命中时迟绑定通道一并压住（视作 explicitId）。prompt_cache_key
        // 只用于归属：翻译层字段白名单不含它，绝不透给上游。
        const sessionInstanceId = codexBackground || openaiAgentId !== "codex" ? null : codexSessionInstanceId(body);
        const chatBody = { ...translateResponsesRequest(body), stream: true };
        // 提交窗在途桥（2026-11-17）：同 chat 路由的 clientPid 捎带（见彼处注）。
        // codex 后台流量按隔离口径连 pid 也不捎带——collector 侧本就排除，这里
        // 连反查都省掉。同一 socket 只反查一次：身份合成的兜底档复用这笔
        // （preSocketPid）。
        const requestClientPid = codexBackground || openaiAgentId === null
          ? null
          : socketFallbackClientPid(req, openaiAgentId, deps);
        // 同 chat 路由：无归属即无实例身份。
        const requestInstanceId = codexBackground || openaiAgentId === null ? null : (sessionInstanceId ?? instanceIdForRequest(req, openaiAgentId, deps, requestClientPid));
        const tracker = deps.metricsCollector?.startRequest({
          providerId: parsedRoute.ok ? parsedRoute.providerId : responsesMatch[1],
          model: chatBody?.model,
          userAgent: req.headers["user-agent"],
          agentId: openaiAgentId,
          instanceId: requestInstanceId,
          surfacePid: zcodeSurfacePidForRequest(req, requestInstanceId, deps),
          clientPid: requestClientPid ?? undefined,
          stream: true,
          path: "openai",
          background: codexBackground,
        });
        if (!codexBackground) {
          bindLateSocketInstance(req, openaiAgentId, deps, tracker, {
            explicitId: requestInstanceId,
          });
        }

        const abortController = new AbortController();
        const onResAborted = () => {
          // Same first-writer-wins abort latch as the chat/completions route.
          if (!res.writableEnded) {
            abortController.abort();
            tracker?.recordEnd({ aborted: true });
          }
        };
        res.on("close", onResAborted);

        try {
          const chainPlan = await handler.planChainChatCompletions(routePath, req.headers, chatBody, openaiAgentId, requestInstanceId);
          if (chainPlan !== null && !chainPlan.ok) {
            tracker?.recordEnd({ status: chainPlan.status, error: { status: chainPlan.status, message: chainPlan.body?.error?.message || "Error" } });
            sendJson(res, chainPlan.status, chainPlan.body);
            return;
          }

          const poolPlan = chainPlan === null
            ? await handler.planPoolChatCompletions(routePath, req.headers, chatBody, requestInstanceId)
            : null;
          if (poolPlan !== null && !poolPlan.ok) {
            tracker?.recordEnd({ status: poolPlan.status, error: { status: poolPlan.status, message: poolPlan.body?.error?.message || "Error" } });
            sendJson(res, poolPlan.status, poolPlan.body);
            return;
          }

          const memberPlan = chainPlan ?? poolPlan;
          // Failover semantics differ by plan kind: chain plans treat an
          // upstream 404 as a node-level failure (the node cannot serve its
          // bound model), pool plans keep 404 request-shaped (passthrough).
          const isFailoverStatus = chainPlan ? isChainFailoverStatus : isPoolFailoverStatus;
          if (chainPlan) tracker?.setAttributeResolver?.((memberId) => chainPlan.attributeOf?.(memberId) ?? null);

          // 聚合段裸模型的终局错误，同 chat/completions 路由（见彼处注）。
          if (aggregate?.status) {
            tracker?.recordEnd({ status: aggregate.status, error: { status: aggregate.status, message: aggregate.body?.error?.message || "Error" } });
            sendJson(res, aggregate.status, aggregate.body);
            return;
          }

          await runStreamWithKeepAlive(res, responsesStreamChannel({
            res,
            tracker,
            abortController,
            deps,
            agentId: openaiAgentId,
            // A resume re-issues the chat body (that is what the upstream
            // takes); the Responses request stays the translator's ctx below.
            originalBody: chatBody,
            // The original Responses body is the translator's ctx: freeform
            // custom-tool names and the request fields echoed onto the
            // response object both come from it.
            responsesCtx: body,
            ...(memberPlan
              ? {
                  callUpstreams: memberPlan.members.map((member) => ({
                    memberId: member.memberId,
                    model: member.model,
                    memberNoun: member.memberNoun,
                    call: (options) => member.call({ signal: abortController.signal, ...options }),
                  })),
                  shouldFailover: (result) => isFailoverStatus(result.status),
                  onMemberSuccess: (member) => memberPlan.noteSuccess(member.memberId, tracker?.ttftMs?.()),
                  onMemberFault: (member) => memberPlan.noteFailure?.(member.memberId),
                  onMemberBegin: (member) => memberPlan.beginMember?.(member.memberId),
                  onMemberEnd: (member) => memberPlan.endMember?.(member.memberId),
                }
              : {
                  callUpstream: (options = {}) => handler.handleChatCompletions(routePath, req.headers, chatBody, { signal: abortController.signal, ...options }),
                }),
          }));
          return;
        } catch (err) {
          if (abortController.signal.aborted) {
            tracker?.recordEnd({ aborted: true });
          } else {
            tracker?.recordEnd({ status: 500, error: { status: 500, message: err.message } });
          }
          throw err;
        } finally {
          res.removeListener("close", onResAborted);
        }
      }

      // ── Anthropic protocol endpoints (native /v1/models, /v1/messages) ──
      // Claude Code, Kimi Code and other Anthropic-native clients speak this
      // protocol directly. The resident relay must serve these routes so they
      // can discover models and send messages without a per-launch relay.

      if (path === "/v1/models" && req.method === "GET") {
        const result = await anthropicHandler.handleModels(req.headers, anthropicAgentIdFrom(req.headers));
        sendJson(res, result.status, result.body);
        return;
      }

      if (path === "/v1/messages" && req.method === "POST") {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, 400, errorBody("invalid_request_error", "request body is not valid JSON"));
          return;
        }

        // Detect the agent from the user-agent header for metrics routing
        // and chain (自动路由) lookup.
        const agentId = anthropicAgentIdFrom(req.headers);
        if (agentId === null) logUnattributedRequest(deps, "anthropic messages", req, body?.model);
        // Claude 非流式 = 引擎内部噪声（见 isClaudeBackgroundMessagesRequest）：
        // 记账面整体隔离，实例身份与 codex 后台同一规则跳过——不挂桶行、不走
        // socket 反查、不订阅迟绑定。
        const claudeBackground = isClaudeBackgroundMessagesRequest(agentId, body);

        // 档位映射接管（Claude 档位名 → 托管模型）：与 per-launch 中继同一顺序纪律，
        // 必须排在号池/链规划与归属读取之前。agentId 由 x-agent-id 或 UA 判定，
        // 所以认不出是 Claude 的请求一律不接管——这条映射只服务 Claude 的词表。
        // 入站模型归一（[1m] 变体标记 + 桌面路由别名）先于档位接管运行：
        // 归一后的 body.model 才是档位接管、池/链规划、记账与回显看到的模型。
        await anthropicHandler.normalizeInboundModel(req.headers, body);
        await anthropicHandler.planTierEntryMessages(req.headers, body, agentId);

        // 提交窗在途桥（2026-11-17）：同 chat 路由的 clientPid 捎带（见彼处注）；
        // claude 后台流量按隔离口径连 pid 都不捎带。同一 socket 只反查一次：身份
        // 合成的兜底档复用这笔（preSocketPid）。
        const requestClientPid = claudeBackground || agentId === null ? null : socketFallbackClientPid(req, agentId, deps);
        // 同 openai 路由：无归属即无实例身份。会话键供智能分流的会话亲和使用，
        // 须在号池/链规划之前算好（只依赖 agentId 与后台标记，与规划无涉）。
        const requestInstanceId = agentId === null || claudeBackground ? null : instanceIdForRequest(req, agentId, deps, requestClientPid);

        // Chain routing (自动路由): body.model === "auto" walks the
        // requesting agent's route chain and takes priority over pool
        // routing (a virtual model no pool member catalog carries).
        const chainPlan = await anthropicHandler.planChainMessages(req.headers, body, agentId, requestInstanceId);

        // Pool routing: a body.model of anthropic/<pool-id>/<model>
        // fans out across the pool's candidate members (sticky member first,
        // then pool order). planPoolMessages returns null for plain provider
        // wire ids — those take the classic path below untouched.
        const poolPlan = chainPlan === null
          ? await anthropicHandler.planPoolMessages(req.headers, body, requestInstanceId)
          : null;

        // Chains and pools share the flat per-member call plan shape
        // ({ members, noteSuccess }), so the fan-out below consumes either.
        const memberPlan = chainPlan ?? poolPlan;
        const planLabel = chainPlan ? `chain for "${chainPlan.agentId}"` : `pool "${poolPlan?.poolId}"`;
        // Failover semantics differ by plan kind: chain plans treat an
        // upstream 404 as a node-level failure (the node cannot serve its
        // bound model), pool plans keep 404 request-shaped (passthrough).
        const isFailoverStatus = chainPlan ? isChainFailoverStatus : isPoolFailoverStatus;

        const tracker = deps.metricsCollector?.startRequest({
          // The tracker's main key is the pool id for pool requests; member
          // attribution rides failure/retry entries as memberId. Plain
          // channel wire-id requests carry their channel id — the fallback
          // chain otherwise ends in stale lastProvider or an empty 未知渠道
          // row.
          providerId: memberPlan?.poolId ?? wireIdToTargetId(body?.model),
          // Stats attribution uses the bare "<provider>/<model>" tail, not
          // the wire ID the client sent: the "anthropic/" prefix is wire
          // identity spoofing and must not reach the journal/panel stats.
          model: wireIdToStatModel(body?.model),
          userAgent: req.headers["user-agent"],
          agentId,
          instanceId: requestInstanceId,
          surfacePid: zcodeSurfacePidForRequest(req, requestInstanceId, deps),
          clientPid: requestClientPid ?? undefined,
          stream: body.stream === true,
          path: "anthropic",
          background: claudeBackground,
        });
        // Auto-route stats attribution: journal/stability rows land on the
        // serving chain node (node + bound model) instead of the virtual
        // model "auto". Pool plans keep pool-level attribution (no resolver).
        if (chainPlan) tracker?.setAttributeResolver?.((memberId) => chainPlan.attributeOf?.(memberId) ?? null);
        if (!claudeBackground) {
          bindLateSocketInstance(req, agentId, deps, tracker, {
            explicitId: requestInstanceId,
          });
        }

        const abortController = new AbortController();
        const onResAborted = () => {
          if (!res.writableEnded) {
            abortController.abort();
            tracker?.recordEnd({ aborted: true });
          }
        };
        res.on("close", onResAborted);

        try {
          if (memberPlan !== null && !memberPlan.ok) {
            tracker?.recordEnd({ status: memberPlan.status, error: { status: memberPlan.status, message: memberPlan.body?.error?.message || "Error" } });
            sendJson(res, memberPlan.status, memberPlan.body);
            return;
          }

          if (body.stream === true) {
            // Resident Anthropic channel: content streams as it arrives, and
            // a turn that already reached the client ends on an event: error
            // frame when the resume budget runs out.
            await runStreamWithKeepAlive(res, anthropicStreamChannel({
              res,
              tracker,
              abortController,
              deps,
              originalBody: body,
              // Unidentified Anthropic traffic keeps the pre-existing
              // master-only behaviour: only an attributed endpoint id is
              // gated by its own switch.
              agentId: agentId ?? null,
              ...(memberPlan
                ? {
                    // One callable per candidate member; the keep-alive loop
                    // gives each member its own retry budget and only the last
                    // member's failure goes terminal. The failover class comes
                    // from the plan kind (chain: any 4xx, pool:
                    // isPoolFailoverStatus); a committed stream never switches
                    // members.
                    callUpstreams: memberPlan.members.map((member) => ({
                      memberId: member.memberId,
                      model: member.model,
                      memberNoun: member.memberNoun,
                      call: (options) => member.call({ signal: abortController.signal, ...options }),
                    })),
                    shouldFailover: (result) => isFailoverStatus(result.status),
                    onMemberSuccess: (member) => memberPlan.noteSuccess(member.memberId, tracker?.ttftMs?.()),
                    onMemberFault: (member) => memberPlan.noteFailure?.(member.memberId),
                    onMemberBegin: (member) => memberPlan.beginMember?.(member.memberId),
                    onMemberEnd: (member) => memberPlan.endMember?.(member.memberId),
                  }
                : {
                    callUpstream: (options = {}) => anthropicHandler.handleMessages(req.headers, body, { signal: abortController.signal, agentId, ...options }),
                  }),
              name: "anthropic",
              logLabel: "anthropic request",
            }));
            return;
          }

          let result;
          let attemptedMembers = 0;
          if (memberPlan) {
            // Non-streaming pool/chain request: one attempt per member (no
            // keep-alive, same as the classic path), failing over on
            // plan-kind channel-level faults (chain: any 4xx, pool:
            // isPoolFailoverStatus). The client receives the LAST member's
            // error when all fail.
            for (let index = 0; index < memberPlan.members.length; index += 1) {
              const member = memberPlan.members[index];
              tracker?.setCurrentMember?.(member.memberId);
              attemptedMembers += 1;
              memberPlan.beginMember?.(member.memberId);
              try {
                result = await member.call({ signal: abortController.signal });
                if (result.status < 400) {
                  memberPlan.noteSuccess(member.memberId, tracker?.ttftMs?.());
                  break;
                }
                const isLastMember = index === memberPlan.members.length - 1;
                if (!isFailoverStatus(result.status)) break;
                // 渠道级故障：这一家本次请求彻底失败，计入降级门控——哪怕它
                // 就是最后一员（此前末位直接 break，永远不计数）。
                memberPlan.noteFailure?.(member.memberId);
                if (isLastMember) break;
                tracker?.recordRetry?.({ reason: `upstream_${result.status}`, memberId: member.memberId, usage: result.body?.usage });
              } finally {
                memberPlan.endMember?.(member.memberId);
              }
            }
            // 结局收口（方案甲·按请求收口）：非流式 failover 的中途行不再逐条
            // 打，请求终结时按结局留唯一一条——恢复带接力链与末位成员身份，
            // 全灭带链与末位状态；首试即过（单成员）保持零行。tracker 的逐次
            // 计数不受影响。
            if (attemptedMembers > 1) {
              const chain = memberPlan.members.slice(0, attemptedMembers).map((m) => m.memberId).join("→");
              if (result.status < 400) {
                deps.logger?.info?.(`${planLabel}: recovered after failover ${chain}${logIdentitySegment(memberPlan.members[attemptedMembers - 1], { originalBody: body })}`);
              } else {
                deps.logger?.warn?.(`${planLabel}: failed after failover ${chain} (last: status ${result.status})`);
              }
            }
          } else {
            result = await anthropicHandler.handleMessages(req.headers, body, { signal: abortController.signal, agentId });
          }
          result = appendFailoverContext(result, attemptedMembers);
          const mappedUsage = anthropicUsageToOpenAI(result.body?.usage);
          if (result.status >= 400) {
            tracker?.recordEnd({ status: result.status, error: { status: result.status, message: result.body?.error?.message || "Error" }, usage: mappedUsage });
          } else {
            tracker?.recordEnd({ status: result.status, usage: mappedUsage });
          }
          sendJson(res, result.status, result.body);
          return;
        } catch (err) {
          if (abortController.signal.aborted) {
            tracker?.recordEnd({ aborted: true });
          } else {
            tracker?.recordEnd({ status: 500, error: { status: 500, message: err.message } });
          }
          throw err;
        } finally {
          res.removeListener("close", onResAborted);
        }
      }

      sendJson(res, 404, openAIError("not_found_error", `unsupported endpoint ${req.method} ${path}`));
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        if (!res.headersSent) {
          sendJson(res, 413, openAIError("invalid_request_error", "request body exceeds the maximum allowed size"));
        }
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, openAIError("api_error", "the relay failed to handle this request"));
      } else {
        res.end();
      }
    }
  });

  return server;
}

// 端口被占时的归属判定必须重试，不能一次定生死。
//
// 一次探针不答并不等于「端口是外人的」：中继的事件循环可能只是被短暂卡住，或
// 机器正忙。2026-10-05 那天 48 次启动失败全部栽在这个一次性判定上——端口从头到
// 尾都握在我们自己的 relay 手里，每一次启动却都判成「外人占用」然后退出。重试
// 之后，瞬时抖动只会让启动慢几秒，不会让它永久起不来；真被外人占着的端口仍然
// 会被正确判出去（每一次都认不出自家 relay）。
export const PORT_OWNER_PROBE_ATTEMPTS = 4;
export const PORT_OWNER_PROBE_DELAY_MS = 750;

export function listenLoopback(server, preferredPort = DEFAULT_RELAY_PORT, deps = {}) {
  const probe = deps.probe ?? probeRelay;
  const attempts = deps.attempts ?? PORT_OWNER_PROBE_ATTEMPTS;
  const delayMs = deps.delayMs ?? PORT_OWNER_PROBE_DELAY_MS;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err.code !== "EADDRINUSE") {
        reject(err);
        return;
      }
      (async () => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          if (attempt > 0) await sleep(delayMs);
          if (await probe(preferredPort)) {
            resolve({
              port: preferredPort,
              reused: true,
              close: () => Promise.resolve(),
            });
            return;
          }
        }
        // 每一次都认不出自家 relay：端口确实在别人手里。带上码，调用方才能把
        // 这一条与「自家 relay 在、只是没答上来」分开记——两者处置完全不同。
        const conflict = new Error(`port ${preferredPort} is in use by another process`);
        conflict.code = "RELAY_PORT_FOREIGN";
        reject(conflict);
      })().catch(reject);
    });
    server.listen(preferredPort, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
