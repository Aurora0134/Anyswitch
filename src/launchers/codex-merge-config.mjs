// Codex config.toml merge — writes Anyswitch store channels into
// ~/.codex/config.toml as [model_providers.anyswitch-<seg>] tables so the
// codex CLI / desktop app routes through the local relay's Responses API
// surface (POST /openai/<seg>/v1/responses).
//
// Same pure-text surgery family as kimi-merge-config.mjs: no TOML parser, the
// managed block is regenerated wholesale on every merge and marked with
// comment markers. Codex's own config writer preserves the markers but appends
// its new tables at the document end, where the MANAGED_END comment
// re-serializes as trailing decor — so codex-owned tables drift INSIDE the
// marker span, and any [model_providers.anyswitch-*] table found outside the
// markers is a stale leftover of a comment-dropping rewrite (the kimi
// :113-121 disease). The strip is content-aware for both shapes: only our
// provider tables and the header-zone comment band are deleted from the span,
// foreign tables inside it are relocated after the fresh block (see
// stripManagedBlockWithSalvage), and unmarked leftovers outside it are
// stripped before the block is appended — no duplicate TOML table
// declarations, and no codex-owned settings lost either way. One legacy
// exception lives in the span walk: a [features] table inside the markers is
// the memories gate an earlier sync's block declared, and the wholesale
// regeneration is what retires it.
//
// Auth header is a literal: the desktop GUI never sees the launcher's env, so
// env_key would be an unrecoverable hard failure there. env_http_headers only
// carries the per-instance id (value is an env var NAME, not a secret); when
// no launcher supplies ANYSWITCH_INSTANCE_ID (GUI), codex simply omits the
// header and traffic folds into the single codex bucket — acceptable.
//
// Model catalog (model_catalog_json): codex's picker lists the built-in 9
// official models unless config.toml points at a static ModelsResponse file.
// writeCodexConfig therefore also generates
// ~/.codex/model-catalogs/anyswitch-models.json from the same channel view as
// the provider tables and anchors a top-level `model_catalog_json` pointer on
// it. The pointer is managed state but lives outside the managed block —
// top-level keys must precede every table, so it can never sit between the
// markers. A pointer naming any other file is the user's own catalog and is
// left untouched; an empty model set writes neither file
// nor pointer, because codex hard-fails config load on an empty catalog.
//
// The model set is NOT part of config.toml's text, so the config result and
// the catalog's own result must be read together: a model-only edit leaves
// config.toml byte-identical (unchanged) while the picker's list is rewritten.
// writeCodexConfig therefore reports `catalog: { state, entries, reason }`
// beside the config result — state is one of written / unchanged / skipped /
// user-pointer / removed, entries is the entry count of the catalog we own
// (0 whenever we write none), reason is the user-facing Chinese line for the
// three states where the model list did NOT reach the picker. The two
// downgrades (no template asset, user's own pointer) keep the already
// generated catalog file instead of deleting it silently: without our pointer
// it is inert, and the next sync regenerates it as soon as the reason is gone.
//
// Catalog granularity is one entry per (channel, model) pair with the channel
// encoded in the slug (<channelId>~<modelId>, channel-model-slug.mjs): codex's
// picker namespace is global and flat, so per-model-id entries silently
// collapsed same-named models across channels, showed no channel name, and —
// because the provider is a single global selector — pinned every call to
// whichever channel the selector happened to point at. The relay strips the
// prefix at its entry and routes by it, so picking a model picks the channel.

import { readFileSync, existsSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHash, atomicWriteFile, pruneBackups } from "../store/atomic-write.mjs";
import { readSidecar as readSidecarFile, writeSidecar as writeSidecarFile, AUTO_CHANNEL_KEY, deriveAnyswitchChannel, isAggregatePlaceholder, withAggregateChannel } from "./merge-common.mjs";
// Shared endpoint-aware derivation of the virtual auto-routing channel
// (merge-common.mjs) — re-exported so the launcher/tests import one module.
export { deriveAutoRouteChannel, deriveAnyswitchChannel } from "./merge-common.mjs";
// Single shared implementation (pool-providers.mjs) — the merge modules must
// never carry their own catalog semantics again.
export { extractManagedProviders } from "../channels/pool-providers.mjs";
import { extractManagedProviders } from "../channels/pool-providers.mjs";
import { catalogForRoot, resolveEndpointEfforts, effortSupplementEnabled, isNonTextModel } from "../catalog/effort-catalog.mjs";
import { packChannelModelSlug, CHANNEL_MODEL_SEPARATOR } from "../channels/channel-model-slug.mjs";
import { resolvePool } from "../channels/pool-routing.mjs";
import { AGGREGATE_ENTRY_SEGMENT } from "../relay/openai-path.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";

const SIDECAR_FILENAME = "codex-sidecar.json";
export const MANAGED_BEGIN = "# >>> anyswitch-managed-codex (managed by Anyswitch; do not edit) >>>";
export const MANAGED_END = "# <<< anyswitch-managed-codex <<<";
// A table header under the managed [model_providers] namespace — quoted or
// bare, including serializer-expanded sub-tables like
// [model_providers.anyswitch-x.http_headers]. Shared by the span walk and the
// unmarked-leftover strip so the two can never disagree about what is ours.
const MANAGED_TABLE_HEADER_RE = /^model_providers\."?anyswitch-/;
// relay 认这个端点时用的 id（须与 store-schema 的 ROUTING_ENDPOINT_IDS 成员一致，
// relay 侧按 x-agent-id 同一条白名单校验）。
const CODEX_AGENT_ID = "codex";
const MANAGED_ID_PREFIX = "anyswitch-";
export const AUTO_PROVIDER_ID = `${MANAGED_ID_PREFIX}${AUTO_CHANNEL_KEY}`;
// codex-rs reserved built-in provider ids (config load errors out when a custom
// table reuses one). "openai" is handled by the legacy migration instead.
const BUILTIN_PROVIDER_IDS = new Set(["amazon-bedrock", "amazon-bedrock-runtime", "ollama", "lmstudio"]);

export function sidecarPath(root) {
  return join(root, SIDECAR_FILENAME);
}

// Sidecar storage is shared (merge-common.mjs); only the filename is
// module-specific.
export function readSidecar(root) {
  return readSidecarFile(sidecarPath(root));
}

export function writeSidecar(root, providerIds) {
  writeSidecarFile(sidecarPath(root), providerIds);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Resolve the codex config.toml path from a process env-style base.
export function codexConfigPath(base = process.env) {
  return join(base.USERPROFILE ?? "", ".codex", "config.toml");
}

// Codex 聚合供应商的地址段固定为保留名 "auto"（relay 在 openai-path.mjs 认领
// 该段做聚合分派），不再借用链头渠道名：链头写法让 codex 报错里的地址随路由
// 配置漂移并指错方向，裸模型还会静默按碰巧的链头路由。存量渠道/号池撞名
// auto 时回落链头段——relay 对同判据退场，两侧不会分叉。
export function deriveCodexAggregateChannel(store) {
  const channel = deriveAnyswitchChannel(store, "codex");
  if (!channel) return null;
  if (store?.providers?.[AGGREGATE_ENTRY_SEGMENT] !== undefined || resolvePool(store, AGGREGATE_ENTRY_SEGMENT)) return channel;
  return { ...channel, baseUrlSegment: AGGREGATE_ENTRY_SEGMENT };
}

// The auto pseudo-channel lands on `anyswitch-auto` whenever its map key is
// the historical AUTO_CHANNEL_KEY; under a name collision with a real "auto"
// channel the real channel owns this table id and the placeholder's table id
// follows its fallback key instead (see withAggregateChannel).
export function managedProviderId(providerId) {
  return `${MANAGED_ID_PREFIX}${providerId}`;
}

// --- model catalog (ModelsResponse for codex's ModelsManager) ---

const CATALOG_TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "../../codex-model-catalog-template.json");
// The pointer value is relative: codex resolves a relative model_catalog_json
// against the codex home dir (~/.codex), and the file travels with the config.
export const CATALOG_POINTER_VALUE = "model-catalogs/anyswitch-models.json";
const CATALOG_POINTER_RE = /^\s*model_catalog_json\s*=\s*(["'])((?:[^"\\]|\\.)*)\1\s*(?:#.*)?$/;

// The field template for generated catalog entries: one verbatim upstream
// models.json entry (shipped as a sibling asset, refreshable from
// openai/codex codex-rs/models-manager/models.json). Returns null when the
// asset is unreadable — the catalog feature then stays off for the sync,
// because a pointer to a catalog we cannot regenerate would hard-fail codex's
// config load, while a missing pointer never breaks the provider tables.
export function loadCodexCatalogTemplate() {
  try {
    return JSON.parse(readFileSync(CATALOG_TEMPLATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

// Flatten the endpoint-visible channels into the catalog's entry list: one
// entry per (channel, model) pair, keyed by the channel-qualified slug so a
// model id offered by several channels shows up once per channel instead of
// collapsing onto the first. The auto pseudo-channel's entries keep their bare
// slug: "auto" is the chain-routing trigger word (body.model === "auto" walks
// the chain) and virtual models are the request names, so neither takes the
// channel prefix. Their display names still carry the Anyswitch channel label,
// exactly like every real channel's rows. The pseudo-channel is recognized by
// its aggregatePlaceholder mark, not its map key: when a real channel already
// holds the "auto" key the placeholder rides a fallback key, and a key check
// would mis-slug its rows ("anyswitch~auto") while stripping the real
// channel's rows of their "auto~" prefix.
export function collectCodexCatalogModels(providers) {
  const models = new Map();
  for (const [providerId, provider] of Object.entries(providers ?? {})) {
    const channelLabel = provider?.channelName ?? provider?.displayName ?? providerId;
    for (const [modelId, model] of Object.entries(provider?.models ?? {})) {
      // The owning provider rides along with the model: the declaration check
      // needs both (provider-level reasoningVariants sits on the provider,
      // per-model levels on the model).
      if (isAggregatePlaceholder(provider)) {
        models.set(modelId, { modelId, model: model ?? {}, provider, channelLabel });
        continue;
      }
      models.set(packChannelModelSlug(providerId, modelId), { modelId, model: model ?? {}, provider, channelLabel });
    }
  }
  return models;
}

// One catalog entry per routable (channel, model) pair. The upstream entry is cloned verbatim
// so every capability codex gates features on (reasoning levels, truncation
// policy, per-model instructions, …) survives; only identity and the fields
// that would shape requests in ways non-OpenAI upstreams reject are
// overridden:
//   - supports_search_tool: a hosted web_search tool spec would 400 upstreams
//     that do not implement OpenAI's server-side tools (codex enables it by
//     default for custom providers otherwise)
//   - prefer_websockets: the template carries upstream's true, but the relay
//     has no WebSocket surface — openai-server.mjs answers upgrade requests
//     with 404 so the client falls back to HTTP; a model codex insists on
//     reaching over WS would hang every request through the catalog
//   - support_verbosity / supports_image_detail_original: request knobs only
//     OpenAI's own backend honors
// multi_agent_version is forced to "v2" even though the template entry leaves
// it null — without it codex disables the subagent tools.
export function buildCodexModelCatalog(models, template, catalog = null) {
  const entries = [];
  let index = 0;
  for (const [slug, collected] of models) {
    const { modelId, model, provider, channelLabel } = collected ?? {};
    const entry = structuredClone(template);
    entry.slug = slug;
    const modelLabel =
      typeof model?.displayName === "string" && model.displayName.length > 0 ? model.displayName : modelId;
    // 渠道名进显示名：选择器每行只读 display_name，跨渠道同名模型不带渠道名
    // 就是无法区分的重复行（wire-id.mjs 的 [provider] 前缀同款理由）。
    entry.display_name = channelLabel ? `${modelLabel} · ${channelLabel}` : modelLabel;
    entry.description = null;
    // Same priority chain as the other six writers: the store's discovered
    // contextWindow wins, otherwise the shared tier map (context-fallback.mjs)
    // fills the gap. The template's GPT-native 272K must not leak through: it
    // would compress every gateway model's session far below its real limit.
    const contextWindow =
      Number.isInteger(model?.contextWindow) && model.contextWindow > 0
        ? model.contextWindow
        : fallbackContextWindow(modelId);
    entry.context_window = contextWindow;
    entry.max_context_window = contextWindow;
    // Same lowercase text/image/audio alphabet on both sides (store-schema
    // ALLOWED_MODALITIES == codex's InputModality wire values).
    if (Array.isArray(model?.inputModalities) && model.inputModalities.length > 0) {
      entry.input_modalities = [...model.inputModalities];
    }
    // Reasoning levels are per-model: the template clone carries GPT-5.5's
    // frozen set, and every entry inheriting it would tell codex that a
    // gateway model speaks exactly what OpenAI's own model speaks. The
    // library (or the store's own declaration) answers per model instead;
    // codex reads its effort picker straight off these two fields.
    //
    // With the switch off there is no library answer, so the entry keeps the
    // template's set — codex's own baseline for the catalog, and the exact
    // behavior every model had before the library existed. Supplementation is
    // what the switch governs; the catalog's required fields are not ours to
    // blank (codex reads reasoning support off this list, and an empty one
    // would remove the picker rather than restore a default).
    //
    // One exception with the switch on: the library's non-text check naming
    // the model means there is no thinking picker to offer at all, so both
    // fields are deleted from the entry instead of being left holding the
    // template's GPT set. Deleting is not blanking — the field goes away
    // entirely rather than stating an empty level list.
    const efforts = catalog
      ? resolveEndpointEfforts(modelId, { catalog, agent: "codex", model, provider })
      : null;
    if (efforts) {
      entry.supported_reasoning_levels = efforts.levels.map((level) => ({
        effort: level,
        description: entry.supported_reasoning_levels?.find((l) => l.effort === level)?.description
          ?? `${level} reasoning effort`,
      }));
      entry.default_reasoning_level = efforts.default;
    } else if (catalog && isNonTextModel(modelId)) {
      delete entry.supported_reasoning_levels;
      delete entry.default_reasoning_level;
    }
    entry.priority = index + 1;
    entry.multi_agent_version = "v2";
    entry.supports_search_tool = false;
    entry.prefer_websockets = false;
    entry.support_verbosity = false;
    entry.default_verbosity = null;
    entry.supports_image_detail_original = false;
    entries.push(entry);
    index += 1;
  }
  return entries.length > 0 ? { models: entries } : null;
}

function unquoteTomlString(raw) {
  return raw.replace(/\\(["\\])/g, "$1");
}

// Strip OUR catalog pointer from the top-level key region (a pointer naming
// our generated catalog is managed state, regenerated on every sync). A
// pointer naming any other file is the user's own catalog: reported back,
// never touched.
function extractCatalogPointer(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTopLevel = true;
  let userPointer = null;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inTopLevel = false;
    if (inTopLevel) {
      const kv = line.match(CATALOG_POINTER_RE);
      if (kv) {
        const value = unquoteTomlString(kv[2]);
        if (value === CATALOG_POINTER_VALUE) continue;
        userPointer ??= value;
      }
    }
    out.push(line);
  }
  return { text: out.join("\n"), userPointer };
}

// A top-level key must sit before the first table header. The match anchors
// the header LINE itself (line-start `[` with only horizontal whitespace
// before it): a `\s*` here would crawl across the blank-line band in front of
// the first table and match there, leaving the whole band in `after` — the
// sync then appended one blank line per round on top of it.
function insertTopLevelKey(text, keyLine) {
  const tableMatch = text.match(/^[ \t]*\[/m);
  if (!tableMatch) {
    const head = text.replace(/\s+$/, "");
    return (head ? `${head}\n\n` : "") + keyLine + "\n";
  }
  const before = text.slice(0, tableMatch.index).replace(/\s+$/, "");
  const after = text.slice(tableMatch.index);
  return (before ? `${before}\n${keyLine}\n\n` : `${keyLine}\n\n`) + after;
}

// A top-level selector key in any TOML key form — bare, double- or
// single-quoted. The re-point rules parse only the bare form; this detector
// exists so the default anchor never duplicates a quoted selector it
// cannot see (a duplicated model_provider key fails codex's config load
// outright).
const SELECTOR_KEY_LINE_RE = /^\s*(?:"model_provider"|'model_provider'|model_provider)\s*=/;

// Fresh installs never carried a manual config, so codex resolves its
// built-in "openai" provider and sends every catalog model to
// api.openai.com — persistent "request timed out" (2026-11-20). Anchor the
// default selector (the aggregate placeholder when present — aggregateKey is
// its providers-map key — else the first managed id; the relay routes by the
// channel-qualified model slug, so one global selector serves every channel). Runs on the head, before the pointer writer and the
// managed block: the pointer line is stripped and re-inserted every sync,
// so anchoring on the merged text would flip the two keys' order on the
// second merge, and anchoring inside the managed block would be dropped by
// the next stripManagedBlock. Any selector the head already carries —
// bare or quoted, parseable or not — blocks the anchor, so no duplicate
// key can be created; protectModelProvider owns re-pointing and removal.
function anchorDefaultModelProvider(head, managed, aggregateKey) {
  if (managed.length === 0) return head;
  const lines = head.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    if (SELECTOR_KEY_LINE_RE.test(lines[index])) return head;
  }
  const target = aggregateKey !== null && managed.includes(aggregateKey)
    ? managedProviderId(aggregateKey)
    : managedProviderId(managed[0]);
  const keyLine = `model_provider = ${tomlString(target)}`;
  const tableMatch = head.match(/^[ \t]*\[/m);
  if (!tableMatch) {
    const trimmed = head.replace(/\s+$/, "");
    return (trimmed ? `${trimmed}\n` : "") + keyLine + "\n";
  }
  const before = head.slice(0, tableMatch.index).replace(/\s+$/, "");
  const after = head.slice(tableMatch.index);
  return (before ? `${before}\n${keyLine}\n\n` : `${keyLine}\n\n`) + after;
}

// One table per channel. codex speaks only the Responses API
// (wire_api="responses"); base_url is a plain string concat target with no
// auto "/v1" suffix, so the full prefix is written out. Pseudo-channels (auto
// routing) name a different relay URL segment than their own id; real channels
// never set baseUrlSegment.
export function buildCodexManagedToml(managedProviders, port, token) {
  const lines = [MANAGED_BEGIN, "# OpenAI Responses API channels routed through the local Anyswitch relay.", ""];
  const managed = [];

  for (const [providerId, provider] of Object.entries(managedProviders)) {
    const segment = provider?.baseUrlSegment ?? providerId;
    const baseUrl = `http://127.0.0.1:${port}/openai/${encodeURIComponent(segment)}/v1`;
    const displayName = provider?.channelName ?? provider?.displayName ?? providerId;
    lines.push(`[model_providers.${tomlString(managedProviderId(providerId))}]`);
    lines.push(`name = ${tomlString(displayName)}`);
    lines.push(`base_url = ${tomlString(baseUrl)}`);
    lines.push(`wire_api = "responses"`);
    lines.push(`http_headers = { "Authorization" = ${tomlString(`Bearer ${token}`)}, "x-agent-id" = ${tomlString(CODEX_AGENT_ID)} }`);
    // env var NAME, not a value: the launcher exports ANYSWITCH_INSTANCE_ID per
    // CLI launch; the GUI has no env and codex then just skips the header.
    lines.push(`env_http_headers = { "x-agent-instance" = "ANYSWITCH_INSTANCE_ID" }`);
    lines.push("");
    managed.push(providerId);
  }

  lines.push(MANAGED_END);
  return { text: lines.join("\n") + "\n", managed };
}

// Self-heal for the desktop-app rewrite that drops comment markers: the
// `anyswitch-` prefix is reserved for managed ids, so any model_providers table
// under it outside the managed block — including serializer-expanded
// sub-tables like [model_providers.anyswitch-x.http_headers] — is a stale
// leftover and must go before the fresh block is appended.
export function stripManagedTables(text) {
  if (!text) return text ?? "";
  const lines = text.split(/\r?\n/);
  const out = [];
  let inManagedTable = false;
  for (const line of lines) {
    const header = line.match(/^\s*\[([^\]]*)\]/);
    if (header) {
      const name = header[1];
      inManagedTable = MANAGED_TABLE_HEADER_RE.test(name);
      if (inManagedTable) continue;
    }
    if (!inManagedTable) out.push(line);
  }
  return out.join("\n").replace(/\s+$/, "") + (text.length ? "\n" : "");
}

// Foreign-table salvage for the managed span. Codex's config writer appends
// new tables at the document end, and the MANAGED_END comment re-serializes
// as the document's trailing decor — after every table codex ever adds. Each
// appended table therefore lands BETWEEN the markers, and a whole-span delete
// would wipe the app's own settings on the next sync (observed with
// marketplaces/plugins/windows/mcp_servers/desktop tables). The span is
// walked table by table instead: our provider tables, the header-zone comment
// band (everything before the first table header), and the [features] gate an
// earlier sync's managed block declared there are dropped — that gate is the
// one managed shape the wholesale regeneration must keep retiring; any other
// complete table is foreign and reported for relocation. Bare key lines
// before the first table header are dropped too: they cannot be re-attached
// after the block (a top-level key after any table header is invalid TOML),
// and codex never writes them there — the only producer of that shape is hand
// editing inside the do-not-edit zone.
const LEGACY_GATE_TABLE_RE = /^(?:"?features"?)(?:\.|$)/;

function salvageManagedSpan(span) {
  const lines = span.split(/\r?\n/);
  const salvage = [];
  let sawTable = false;
  let inOursTable = false;
  for (const line of lines) {
    if (/^\s*$/.test(line)) continue;
    const header = line.match(/^\s*\[([^\]]*)\]/);
    if (header) {
      sawTable = true;
      inOursTable = MANAGED_TABLE_HEADER_RE.test(header[1]) || LEGACY_GATE_TABLE_RE.test(header[1]);
      if (!inOursTable) salvage.push(line);
      continue;
    }
    if (!sawTable) continue; // header zone: our comment band
    if (!inOursTable) salvage.push(line);
  }
  return salvage.join("\n");
}

// Strip the managed block, reporting foreign content that had drifted inside
// the span so the caller can relocate it instead of losing it. `text` is the
// config with the whole marker span removed (the exact output the
// pre-salvage stripManagedBlock produced); `salvage` is the foreign tables
// that must be re-attached after the fresh block.
export function stripManagedBlockWithSalvage(text) {
  const begin = text.indexOf(MANAGED_BEGIN);
  if (begin === -1) return { text: text.replace(/\s+$/, "") + (text.length ? "\n" : ""), salvage: "" };
  const end = text.indexOf(MANAGED_END, begin);
  if (end === -1) {
    const err = new Error("refusing to overwrite codex config.toml with a truncated Anyswitch managed block");
    err.code = "UNPARSEABLE_CODEX_CONFIG";
    throw err;
  }
  const before = text.slice(0, begin).replace(/\s+$/, "");
  const after = text.slice(end + MANAGED_END.length).replace(/^\s+/, "");
  const salvage = salvageManagedSpan(text.slice(begin + MANAGED_BEGIN.length, end));
  const parts = [];
  if (before) parts.push(before);
  if (after) parts.push(after);
  const stripped = parts.length ? parts.join("\n\n") + "\n" : "";
  return { text: stripped, salvage };
}

// String view over the salvage-aware core for callers that only need the span
// removed (uninstall sweeps, byok import).
export function stripManagedBlock(text) {
  return stripManagedBlockWithSalvage(text).text;
}

// Legacy migration: the pre-integration manual config pairs a top-level
// `openai_base_url` pointing at the relay root (where /responses 404s) with
// `model_provider = "openai"`. The stray key is dropped wholesale; the
// selector is re-anchored onto a managed entry by protectModelProvider below.
function dropLegacyKeys(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTopLevel = true;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inTopLevel = false;
    if (inTopLevel && /^\s*openai_base_url\s*=/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

// Selector protection, run on the fully merged text (so current managed tables
// count as defined). The top-level `model_provider` is the user's own choice
// and is only re-pointed when it can no longer resolve: the legacy "openai"
// selector, a stale `anyswitch-*` id from a previous managed set, or a
// dangling id with no table anywhere. Anything else — a current managed id, a
// user-defined provider, another built-in — is left untouched, as is an absent
// selector (the fresh-install default anchor is anchorDefaultModelProvider's
// business, run earlier on the head). When the managed set emptied out
// entirely, our own stale selector is dropped instead of left dangling: a
// dangling id fails codex's config load outright, and falling back to
// codex's default provider is the removal semantics.
//
// aggregateKey is the aggregate placeholder's providers-map key (null when the
// sync has no placeholder): the re-point target prefers it, so a real channel
// that happens to be named "auto" never inherits the placeholder's preferred
// slot under a collision.
export function protectModelProvider(text, managed, aggregateKey = AUTO_CHANNEL_KEY) {
  const managedIds = managed.map(managedProviderId);
  const target = managedIds.length === 0
    ? null
    : (managed.includes(aggregateKey) ? managedProviderId(aggregateKey) : managedIds[0]);

  const defined = new Set(managedIds);
  for (const match of text.matchAll(/^\s*\[model_providers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[^\]]*)?\]\s*$/gm)) {
    defined.add(match[1] ?? match[2]);
  }

  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    const kv = lines[index].match(/^(\s*model_provider\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/);
    if (!kv) continue;
    const value = kv[3];
    const staleManaged = value.startsWith(MANAGED_ID_PREFIX) && !defined.has(value);
    if (managedIds.length === 0) {
      // Every channel was removed: our stale selector can never resolve
      // again — drop it. A value outside our prefix stays, ours or not.
      if (!staleManaged) return text;
      lines.splice(index, 1);
      return lines.join("\n");
    }
    const dangling = !value.startsWith(MANAGED_ID_PREFIX) && value !== "openai"
      && !defined.has(value) && !BUILTIN_PROVIDER_IDS.has(value);
    if (value === "openai" || staleManaged || dangling) {
      lines[index] = `${kv[1]}${tomlString(target)}${kv[4]}`;
      return lines.join("\n");
    }
    return text;
  }
  return text;
}

// model 键保护，与 protectModelProvider 同语义：只在值无法解析时改指。渠道
// 限定 slug（本轮起目录的形态）不在现役目录里 = 悬空（渠道删除/改名、模型
// 下架、桌面 App 重写后配置漂移），改指 auto（有链时）或目录首条；裸模型
// id（无 "~"）一律不动——它可能是用户手写、经 URL 段回落路由的合法选择，
// 托管块无权替用户收回。指针指向用户自己的 catalog 或目录为空时不插手。
export function protectModelKey(text, catalogModels, catalogPointer) {
  if (catalogPointer !== "ours" || catalogModels.size === 0) return text;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*\[/.test(lines[index])) break; // top-level keys end at the first table
    const kv = lines[index].match(/^(\s*model\s*=\s*)(["'])([^"']*)\2(\s*(?:#.*)?)$/);
    if (!kv) continue;
    const value = kv[3];
    if (!value.includes(CHANNEL_MODEL_SEPARATOR)) return text;
    if (catalogModels.has(value)) return text;
    const fallback = catalogModels.has(AUTO_CHANNEL_KEY)
      ? AUTO_CHANNEL_KEY
      : catalogModels.keys().next().value;
    lines[index] = `${kv[1]}${tomlString(fallback)}${kv[4]}`;
    return lines.join("\n");
  }
  return text;
}

// 收敛本模块自己制造的残留：顶层键区与首表之间紧贴表头的那个空行连续段折叠
// 至至多一个空行（旧 insertTopLevelKey 把「首个表头」匹配点落在空行带上，每
// 轮同步净增一空行，生产 config.toml 积了 ~900 个空行）。范围严格限于此区域：
// 表内空行与用户键与键之间的空行一律不动。
function collapseTopLevelBlankRun(text) {
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTable <= 0) return text;
  let runStart = firstTable;
  while (runStart > 0 && /^\s*$/.test(lines[runStart - 1])) runStart -= 1;
  if (firstTable - runStart <= 1) return text;
  return [...lines.slice(0, runStart), "", ...lines.slice(firstTable)].join("\n");
}

export function mergeCodexConfigToml(existingText, managedProviders, port, token, autoChannel = null, catalogTemplate = null, effortCatalog = null) {
  const { text: stripped, salvage } = stripManagedBlockWithSalvage(existingText ?? "");
  const preserved = dropLegacyKeys(stripManagedTables(stripped));
  // The managed block is regenerated wholesale on every merge, so appending
  // the virtual auto-routing channel here is also its whole cleanup story:
  // once the endpoint's chain is deleted, autoChannel derives as null and the
  // next sync's block simply no longer contains the placeholder's table.
  const providers = withAggregateChannel(managedProviders, autoChannel);
  // The placeholder's providers-map key (null when absent): under a collision
  // it does not sit on "auto", and the anchor/protect passes below locate its
  // table by this key instead of assuming AUTO_CHANNEL_KEY.
  const aggregateKey = Object.keys(providers).find((key) => isAggregatePlaceholder(providers[key])) ?? null;
  const { text: managedText, managed } = buildCodexManagedToml(providers, port, token);
  // The catalog pointer is regenerated from the same channel view as the
  // provider tables. A null catalogTemplate (asset unreadable) keeps the
  // feature off: our stale pointer is stripped and no fresh one is written.
  const catalogModels = catalogTemplate ? collectCodexCatalogModels(providers) : new Map();
  const pointer = extractCatalogPointer(preserved);
  let head = collapseTopLevelBlankRun(pointer.text);
  head = anchorDefaultModelProvider(head, managed, aggregateKey);
  let catalogPointer = "none";
  if (pointer.userPointer !== null) {
    catalogPointer = "user";
  } else if (catalogModels.size > 0) {
    head = insertTopLevelKey(head, `model_catalog_json = ${tomlString(CATALOG_POINTER_VALUE)}`);
    catalogPointer = "ours";
  }
  const trimmedHead = head.replace(/\s+$/, "");
  let merged = trimmedHead ? `${trimmedHead}\n\n${managedText}` : managedText;
  // Relocated foreign tables re-attach after the fresh block: anything ahead
  // of it would only be captured again, because the block always re-appends
  // at EOF. From the next merge on they live in the head, ahead of the block
  // — a one-time layout flip, byte-stable thereafter.
  if (salvage) merged = `${merged.replace(/\s+$/, "")}\n\n${salvage}\n`;
  const protectedText = protectModelKey(protectModelProvider(merged, managed, aggregateKey), catalogModels, catalogPointer);
  return { text: protectedText, managed, catalogModels, catalogPointer, effortCatalog };
}

export function readCodexConfigToml(filePath) {
  if (!existsSync(filePath)) return "";
  return readFileSync(filePath, "utf8");
}

export function writeCodexConfigTomlWithBackup(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const hash = contentHash(text);
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, "utf8");
    if (contentHash(existing) === hash) return { ok: true, unchanged: true };
  }
  let backupPath;
  if (existsSync(filePath)) {
    backupPath = join(dir, `config.backup.${timestamp()}.toml`);
    copyFileSync(filePath, backupPath);
  }
  atomicWriteFile(filePath, text);
  // Trim to the newest 5 backups: unbounded retention accumulates
  // token-bearing config copies on disk.
  pruneBackups(dir, "config.backup.");
  return { ok: true, unchanged: false, backupPath };
}

// Catalog file sync, called around the config write. The file is synced even
// when config.toml itself was unchanged: the model set is not part of the
// config text, so a model-only edit would otherwise never reach the picker.
function catalogFilePath(codexDir) {
  return join(codexDir, "model-catalogs", "anyswitch-models.json");
}

// User-facing copy for the three states in which the model list did not reach
// the picker. This text goes straight into the sync log and the panel's result
// banner, so it talks about the model list in the user's Codex — never about
// assets, pointers, files or why the code decided so.
const CATALOG_REASON_SKIPPED = "模型列表这次没能生成，Codex 暂时只用自带的内置模型。";
const CATALOG_REASON_USER_POINTER = "你的 Codex 已指定了自己的模型列表来源，我们不再更新它。";
const CATALOG_REASON_REMOVED = "当前没有可同步的模型，Codex 的模型列表已恢复为自带的内置模型。";

// Reported on the paths that never reach the catalog at all (no channels to
// sync, unreadable or unparseable config). Always present, so a caller can
// read result.catalog.state without guarding for undefined.
function untouchedCatalog() {
  return { state: "unchanged", entries: 0 };
}

// Returns what happened to the generated file: "written" when the bytes just
// landed, "unchanged" when the file already carried exactly this catalog (no
// rewrite, no needless churn on a file codex may be reading), "removed" when
// there is nothing to write at all.
function writeCatalogFile(codexDir, catalogModels, template, effortCatalog = null) {
  const catalog = buildCodexModelCatalog(catalogModels, template, effortCatalog);
  // Unreachable in practice (the "ours" pointer implies a non-empty model
  // set); treated as "removed" so the caller strips the now-dangling pointer
  // rather than leaving one behind.
  if (!catalog) return { state: "removed", entries: 0 };
  const filePath = catalogFilePath(codexDir);
  const text = JSON.stringify(catalog, null, 2) + "\n";
  if (existsSync(filePath) && contentHash(readFileSync(filePath, "utf8")) === contentHash(text)) {
    return { state: "unchanged", entries: catalog.models.length };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  atomicWriteFile(filePath, text);
  return { state: "written", entries: catalog.models.length };
}

function removeCatalogFile(codexDir) {
  try {
    rmSync(catalogFilePath(codexDir), { force: true });
  } catch {
    // best-effort: the pointer is already gone from the config just written,
    // so a leftover file is inert and the next sync retries the removal
  }
}

// High-level write: read existing config, merge managed providers, write back
// with backup. Returns { ok, unchanged, backupPath?, reason?, catalog } where
// catalog is { state, entries, reason? } describing what happened to the
// generated model list — see the header. catalogTemplateOverride is a seam for
// tests and simulations: passing null reproduces an unreadable template asset,
// leaving it out (the only production form) reads the shipped asset.
// Fail-closed: a config whose managed block cannot be parsed is reported,
// never overwritten.
export function writeCodexConfig(store, port, token, sidecarRoot, configPath = codexConfigPath(), catalog = null, effortsEnabled = null, catalogTemplateOverride = undefined) {
  const managedProviders = extractManagedProviders(store);
  const autoChannel = deriveCodexAggregateChannel(store);
  const previousManaged = readSidecar(sidecarRoot).providers;
  if (Object.keys(managedProviders).length === 0 && !autoChannel && previousManaged.length === 0) {
    return { ok: true, unchanged: true, reason: "no Anyswitch providers with models", catalog: untouchedCatalog() };
  }
  let existing;
  try {
    existing = readCodexConfigToml(configPath);
  } catch (error) {
    return { ok: false, unchanged: true, reason: error.message, catalog: untouchedCatalog() };
  }
  const catalogTemplate = catalogTemplateOverride === undefined ? loadCodexCatalogTemplate() : catalogTemplateOverride;
  // Switch off → the catalog keeps the template's frozen levels rather than
  // gaining per-model ones from the library. The catalog file is rewritten
  // wholesale on every sync, so a previous sync's levels do not survive.
  const effectiveCatalog = (effortsEnabled ?? effortSupplementEnabled(sidecarRoot))
    ? (catalog ?? catalogForRoot(sidecarRoot))
    : null;
  let merged;
  try {
    merged = mergeCodexConfigToml(existing, managedProviders, port, token, autoChannel, catalogTemplate, effectiveCatalog);
  } catch (error) {
    if (error?.code === "UNPARSEABLE_CODEX_CONFIG") {
      return { ok: false, unchanged: true, reason: error.message, catalog: untouchedCatalog() };
    }
    throw error;
  }
  // The catalog file lands before the config that points at it, so a codex
  // launch racing the sync can never meet a dangling model_catalog_json
  // pointer.
  let catalogStatus;
  if (merged.catalogPointer === "user") {
    // The user's own source wins: we write no catalog of ours and never touch
    // theirs. Our previously generated file is kept (see the removal below) —
    // deleting it was the silent half of this downgrade.
    catalogStatus = { state: "user-pointer", entries: 0, reason: CATALOG_REASON_USER_POINTER };
  } else if (!catalogTemplate) {
    // No template asset: the pointer stays off for this sync, but the already
    // generated file is kept — without our pointer it is inert, and the next
    // sync regenerates it as soon as the asset is readable again.
    catalogStatus = { state: "skipped", entries: 0, reason: CATALOG_REASON_SKIPPED };
  } else if (merged.catalogPointer === "ours") {
    const written = writeCatalogFile(dirname(configPath), merged.catalogModels, catalogTemplate, merged.effortCatalog);
    catalogStatus = written.state === "removed"
      ? { state: "removed", entries: 0, reason: CATALOG_REASON_REMOVED }
      : { state: written.state, entries: written.entries };
  } else {
    // Empty model set: no pointer was written and nothing will ever
    // regenerate the file, so it is cleaned up.
    catalogStatus = { state: "removed", entries: 0, reason: CATALOG_REASON_REMOVED };
  }
  const writeResult = writeCodexConfigTomlWithBackup(configPath, merged.text);
  if (writeResult.ok) {
    writeSidecar(sidecarRoot, merged.managed);
    // Only the empty model set still removes the file, and it runs after the
    // config write: an outdated-but-present catalog still loads, a missing one
    // fails config load outright. The two downgrades above keep it — a stale
    // file without our pointer is inert, and both reasons can disappear on the
    // next sync.
    if (catalogStatus.state === "removed") removeCatalogFile(dirname(configPath));
  }
  return { ...writeResult, catalog: catalogStatus };
}
