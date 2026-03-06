import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

type JsonObject = Record<string, any>;

type SyncOptions = {
  providers?: string[];
  dryRun?: boolean;
  reason?: string;
};

type ProviderDefaults = {
  baseUrl: string;
  api: string;
  modelsDevProvider: string;
  live?: "openai" | "openrouter" | "github-copilot";
};

type ModelsDevCatalog = Record<string, { models?: Record<string, JsonObject> }>;

type AgentCatalog = {
  agentId: string;
  path: string;
  data: JsonObject;
};

type LiveProviderData = {
  ids: Set<string>;
  modelsById: Map<string, JsonObject>;
  source: "live" | "fallback";
  notes: string[];
};

type SyncSummary = {
  providers: Array<{
    provider: string;
    modelCount: number;
    idsDiscovered: number;
    source: string;
    notes: string[];
  }>;
  writes: {
    configUpdated: boolean;
    agentCatalogsUpdated: string[];
  };
};

const MODELS_DEV_URL = "https://models.dev/api.json";
const USER_AGENT = "OpenClaw model-live-sync plugin";
const DEFAULT_PROVIDERS = ["openai", "openrouter", "github-copilot", "openai-codex"];
const LAST_REPORT_FILE = "model-live-sync-last.json";

const PROVIDER_DEFAULTS: Record<string, ProviderDefaults> = {
  openai: {
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    modelsDevProvider: "openai",
    live: "openai",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    modelsDevProvider: "openrouter",
    live: "openrouter",
  },
  "github-copilot": {
    baseUrl: "https://api.individual.githubcopilot.com",
    api: "openai-codex-responses",
    modelsDevProvider: "github-copilot",
    live: "github-copilot",
  },
  "openai-codex": {
    baseUrl: "https://chatgpt.com/backend-api",
    api: "openai-codex-responses",
    modelsDevProvider: "openai",
  },
};

function asRecord(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function uniq(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function sortStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function pickFirstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function pickFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function pickFirstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function toInputModalities(...values: unknown[]): string[] {
  const allowed = new Set(["text", "image"]);
  for (const value of values) {
    const arr = asArray<string>(value)
      .map((item) => String(item).trim().toLowerCase())
      .filter((item) => allowed.has(item));
    if (arr.length > 0) return uniq(arr);
  }
  return ["text"];
}

function toCostRecord(value: unknown): JsonObject | undefined {
  const record = asRecord(value);
  const out: JsonObject = {};
  for (const [from, to] of [
    ["input", "input"],
    ["output", "output"],
    ["cacheRead", "cacheRead"],
    ["cache_read", "cacheRead"],
    ["cacheWrite", "cacheWrite"],
    ["cache_write", "cacheWrite"],
    ["inputAudio", "inputAudio"],
    ["input_audio", "inputAudio"],
    ["outputAudio", "outputAudio"],
    ["output_audio", "outputAudio"],
  ] as const) {
    const num = pickFirstNumber(record[from]);
    if (num !== undefined) out[to] = num;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function convertOpenRouterPricingToPerMillion(pricing: JsonObject): JsonObject | undefined {
  const out: JsonObject = {};
  const input = pickFirstNumber(pricing.prompt);
  const output = pickFirstNumber(pricing.completion);
  const cacheRead = pickFirstNumber(pricing.cache_read);
  const cacheWrite = pickFirstNumber(pricing.cache_write);
  if (input !== undefined) out.input = input * 1_000_000;
  if (output !== undefined) out.output = output * 1_000_000;
  if (cacheRead !== undefined) out.cacheRead = cacheRead * 1_000_000;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite * 1_000_000;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseOpenRouterInputModalities(architecture: JsonObject): string[] {
  const explicit = toInputModalities(architecture.input_modalities);
  if (explicit.length > 0 && explicit[0] !== "text") return explicit;
  const modality = pickFirstString(architecture.modality);
  if (!modality) return explicit;
  const [input] = modality.split("->", 1);
  const pieces = input
    .split("+")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return pieces.length > 0 ? uniq(pieces) : explicit;
}

function modelsDevEntryFor(
  modelsDev: ModelsDevCatalog,
  providerId: string,
  modelId: string,
): JsonObject | undefined {
  const mappedProvider = PROVIDER_DEFAULTS[providerId]?.modelsDevProvider ?? providerId;
  const provider = asRecord(modelsDev[mappedProvider]);
  const models = asRecord(provider.models);
  return asRecord(models[modelId]);
}

function findExistingModel(providerEntry: JsonObject, modelId: string): JsonObject | undefined {
  const models = asArray<JsonObject>(providerEntry.models);
  return models.find((model) => pickFirstString(model.id) === modelId);
}

function findMainAgentDir(cfg: JsonObject): string {
  const agents = asArray<JsonObject>(asRecord(cfg.agents).list);
  const main =
    agents.find((agent) => pickFirstString(agent.id) === "main") ??
    agents.find((agent) => agent.default === true) ??
    agents[0];
  const agentDir = pickFirstString(main?.agentDir);
  if (agentDir) return agentDir;
  return path.join(os.homedir(), ".openclaw", "agents", "main", "agent");
}

async function readJsonFile(filePath: string): Promise<JsonObject | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

async function writeJsonFile(filePath: string, value: JsonObject): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function collectModelRefsFromValue(value: unknown, providerId: string, out: Set<string>): void {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const prefix = `${providerId}/`;
    if (trimmed.startsWith(prefix)) {
      out.add(trimmed.slice(prefix.length));
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectModelRefsFromValue(item, providerId, out);
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  for (const [key, entry] of Object.entries(value as JsonObject)) {
    collectModelRefsFromValue(key, providerId, out);
    collectModelRefsFromValue(entry, providerId, out);
  }
}

function collectReferencedModelIds(
  providerId: string,
  cfg: JsonObject,
  rootProviderEntry: JsonObject,
  agentCatalogs: AgentCatalog[],
): Set<string> {
  const out = new Set<string>();
  collectModelRefsFromValue(cfg, providerId, out);
  const rootModels = asArray<JsonObject>(rootProviderEntry.models);
  for (const model of rootModels) {
    const id = pickFirstString(model.id);
    if (id) out.add(id);
  }
  for (const catalog of agentCatalogs) {
    const provider = asRecord(asRecord(catalog.data.providers)[providerId]);
    const models = asArray<JsonObject>(provider.models);
    for (const model of models) {
      const id = pickFirstString(model.id);
      if (id) out.add(id);
    }
  }
  return out;
}

async function loadAgentCatalogs(cfg: JsonObject): Promise<AgentCatalog[]> {
  const agents = asArray<JsonObject>(asRecord(cfg.agents).list);
  const catalogs: AgentCatalog[] = [];
  for (const agent of agents) {
    const agentId = pickFirstString(agent.id);
    const agentDir = pickFirstString(agent.agentDir);
    if (!agentId || !agentDir) continue;
    const filePath = path.join(agentDir, "models.json");
    const data = (await readJsonFile(filePath)) ?? { providers: {} };
    catalogs.push({ agentId, path: filePath, data });
  }
  if (catalogs.length === 0) {
    const fallbackPath = path.join(findMainAgentDir(cfg), "models.json");
    const data = (await readJsonFile(fallbackPath)) ?? { providers: {} };
    catalogs.push({ agentId: "main", path: fallbackPath, data });
  }
  return catalogs;
}

async function loadAuthProfiles(cfg: JsonObject): Promise<JsonObject> {
  const authStorePath = path.join(findMainAgentDir(cfg), "auth-profiles.json");
  const data = await readJsonFile(authStorePath);
  return asRecord(data?.profiles);
}

function resolveProviderToken(
  providerId: string,
  cfg: JsonObject,
  rootProviderEntry: JsonObject,
  agentCatalogs: AgentCatalog[],
  authProfiles: JsonObject,
): string | undefined {
  const envMap: Record<string, string | undefined> = {
    openai: process.env.OPENAI_API_KEY,
    openrouter: process.env.OPENROUTER_API_KEY,
  };
  if (isNonEmptyString(envMap[providerId])) {
    return envMap[providerId];
  }

  const currentValues = [
    pickFirstString(rootProviderEntry.apiKey),
    ...agentCatalogs.map((catalog) =>
      pickFirstString(asRecord(asRecord(catalog.data.providers)[providerId]).apiKey),
    ),
  ].filter(isNonEmptyString);
  if (currentValues.length > 0) {
    return currentValues[0];
  }

  for (const profile of Object.values(authProfiles)) {
    const record = asRecord(profile);
    if (pickFirstString(record.provider) !== providerId) continue;
    const type = pickFirstString(record.type);
    if (type === "api_key") {
      const key = pickFirstString(record.key);
      if (key) return key;
    }
    if (type === "token") {
      const token = pickFirstString(record.token);
      if (token) return token;
    }
    if (type === "oauth") {
      const access = pickFirstString(record.access);
      if (access) return access;
    }
  }

  return undefined;
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<any> {
  const headers = new Headers(init.headers ?? {});
  if (!headers.has("User-Agent")) headers.set("User-Agent", USER_AGENT);
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`${response.status} ${response.statusText}${text ? ` :: ${text.slice(0, 300)}` : ""}`);
  }
  return await response.json();
}

async function fetchModelsDev(): Promise<ModelsDevCatalog> {
  const data = await fetchJson(MODELS_DEV_URL);
  return asRecord(data) as ModelsDevCatalog;
}

async function fetchOpenAiLive(apiKey: string): Promise<LiveProviderData> {
  const data = await fetchJson("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const ids = new Set<string>();
  for (const row of asArray<JsonObject>(data.data)) {
    const id = pickFirstString(row.id);
    if (id) ids.add(id);
  }
  return { ids, modelsById: new Map(), source: "live", notes: [`live ids: ${ids.size}`] };
}

async function fetchOpenRouterLive(apiKey: string): Promise<LiveProviderData> {
  const data = await fetchJson("https://openrouter.ai/api/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const ids = new Set<string>();
  const modelsById = new Map<string, JsonObject>();
  for (const row of asArray<JsonObject>(data.data)) {
    const id = pickFirstString(row.id);
    if (!id) continue;
    ids.add(id);
    modelsById.set(id, {
      id,
      name: pickFirstString(row.name),
      reasoning:
        asArray<string>(row.supported_parameters).some((value) =>
          ["reasoning", "include_reasoning"].includes(String(value)),
        ) || pickFirstBoolean(asRecord(row.architecture).reasoning),
      input: parseOpenRouterInputModalities(asRecord(row.architecture)),
      contextWindow: pickFirstNumber(
        row.context_length,
        asRecord(row.top_provider).context_length,
      ),
      maxTokens: pickFirstNumber(asRecord(row.top_provider).max_completion_tokens),
      cost: convertOpenRouterPricingToPerMillion(asRecord(row.pricing)),
    });
  }
  return { ids, modelsById, source: "live", notes: [`live ids: ${ids.size}`] };
}

async function fetchGithubCopilotLive(token: string, baseUrl: string): Promise<LiveProviderData> {
  const data = await fetchJson(`${baseUrl.replace(/\/$/, "")}/models`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const ids = new Set<string>();
  const modelsById = new Map<string, JsonObject>();
  for (const row of asArray<JsonObject>(data.data)) {
    const id = pickFirstString(row.id);
    if (!id) continue;
    ids.add(id);
    const capabilities = asRecord(row.capabilities);
    const limits = asRecord(capabilities.limits);
    const supports = asRecord(capabilities.supports);
    modelsById.set(id, {
      id,
      name: pickFirstString(row.name),
      reasoning: asArray<string>(supports.reasoning_effort).length > 0,
      input: uniq([
        "text",
        pickFirstBoolean(supports.vision) ? "image" : "",
      ]),
      contextWindow: pickFirstNumber(limits.max_context_window_tokens),
      maxTokens: pickFirstNumber(limits.max_output_tokens),
    });
  }
  return { ids, modelsById, source: "live", notes: [`live ids: ${ids.size}`] };
}

async function fetchLiveProviderData(
  providerId: string,
  cfg: JsonObject,
  rootProviderEntry: JsonObject,
  agentCatalogs: AgentCatalog[],
  authProfiles: JsonObject,
): Promise<LiveProviderData> {
  const providerDefaults = PROVIDER_DEFAULTS[providerId];
  const notes: string[] = [];
  const fallback: LiveProviderData = {
    ids: new Set(),
    modelsById: new Map(),
    source: "fallback",
    notes,
  };
  if (!providerDefaults?.live) {
    notes.push("live discovery not implemented for provider");
    return fallback;
  }

  const token = resolveProviderToken(providerId, cfg, rootProviderEntry, agentCatalogs, authProfiles);
  if (!token) {
    notes.push("missing live credential");
    return fallback;
  }

  try {
    switch (providerDefaults.live) {
      case "openai":
        return await fetchOpenAiLive(token);
      case "openrouter":
        return await fetchOpenRouterLive(token);
      case "github-copilot":
        return await fetchGithubCopilotLive(
          token,
          pickFirstString(rootProviderEntry.baseUrl) ?? providerDefaults.baseUrl,
        );
      default:
        notes.push("unsupported live provider");
        return fallback;
    }
  } catch (error) {
    notes.push(`live fetch failed: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

function normalizeModelEntry(params: {
  providerId: string;
  modelId: string;
  existingModel?: JsonObject;
  modelsDevModel?: JsonObject;
  liveModel?: JsonObject;
}): JsonObject {
  const { providerId, modelId, existingModel, modelsDevModel, liveModel } = params;
  const defaults = PROVIDER_DEFAULTS[providerId];
  const existing = asRecord(existingModel);
  const md = asRecord(modelsDevModel);
  const live = asRecord(liveModel);
  const mdLimit = asRecord(md.limit);
  const mdModalities = asRecord(md.modalities);
  const mergedCost = {
    ...toCostRecord(existing.cost),
    ...toCostRecord(md.cost),
    ...toCostRecord(live.cost),
  };

  const entry: JsonObject = {
    ...existing,
    id: modelId,
    name: pickFirstString(live.name, md.name, existing.name) ?? modelId,
    reasoning: pickFirstBoolean(live.reasoning, md.reasoning, existing.reasoning) ?? false,
    input: toInputModalities(live.input, mdModalities.input, existing.input),
    contextWindow:
      pickFirstNumber(live.contextWindow, mdLimit.context, existing.contextWindow) ?? existing.contextWindow,
    maxTokens:
      pickFirstNumber(live.maxTokens, mdLimit.output, existing.maxTokens) ?? existing.maxTokens,
    cost: Object.keys(mergedCost).length > 0 ? mergedCost : existing.cost ?? { input: 0, output: 0 },
  };

  const modelApi = pickFirstString(existing.api, defaults?.api);
  if (modelApi) entry.api = modelApi;

  return entry;
}

function buildProviderEntry(
  providerId: string,
  existingProviderEntry: JsonObject,
  models: JsonObject[],
): JsonObject {
  const defaults = PROVIDER_DEFAULTS[providerId];
  return {
    ...existingProviderEntry,
    ...(defaults?.baseUrl && !pickFirstString(existingProviderEntry.baseUrl)
      ? { baseUrl: defaults.baseUrl }
      : {}),
    ...(defaults?.api && !pickFirstString(existingProviderEntry.api) ? { api: defaults.api } : {}),
    models,
  };
}

async function runSync(api: OpenClawPluginApi, options: SyncOptions = {}): Promise<SyncSummary> {
  const cfg = clone(api.runtime.config.loadConfig()) as JsonObject;
  const rootModels = asRecord(cfg.models);
  const rootProviders = asRecord(rootModels.providers);
  const agentCatalogs = await loadAgentCatalogs(cfg);
  const authProfiles = await loadAuthProfiles(cfg);
  const modelsDev = await fetchModelsDev();
  const providers = sortStrings(
    (options.providers?.length ? options.providers : DEFAULT_PROVIDERS).map((item) => item.trim()),
  );

  const summary: SyncSummary = {
    providers: [],
    writes: { configUpdated: false, agentCatalogsUpdated: [] },
  };

  for (const providerId of providers) {
    const existingRootProvider = asRecord(rootProviders[providerId]);
    const live = await fetchLiveProviderData(providerId, cfg, existingRootProvider, agentCatalogs, authProfiles);
    const referencedIds = collectReferencedModelIds(providerId, cfg, existingRootProvider, agentCatalogs);
    for (const id of referencedIds) live.ids.add(id);

    const ids = sortStrings(live.ids);
    const models: JsonObject[] = [];
    for (const modelId of ids) {
      const mdModel = modelsDevEntryFor(modelsDev, providerId, modelId);
      const liveModel = live.modelsById.get(modelId);
      const existingModel = findExistingModel(existingRootProvider, modelId);
      const normalized = normalizeModelEntry({
        providerId,
        modelId,
        existingModel,
        modelsDevModel: mdModel,
        liveModel,
      });
      models.push(normalized);
    }

    if (models.length === 0) {
      summary.providers.push({
        provider: providerId,
        modelCount: 0,
        idsDiscovered: 0,
        source: live.source,
        notes: [...live.notes, "no model ids available"],
      });
      continue;
    }

    const nextProviderEntry = buildProviderEntry(providerId, existingRootProvider, models);
    rootProviders[providerId] = nextProviderEntry;

    for (const catalog of agentCatalogs) {
      const providersRecord = asRecord(catalog.data.providers);
      const existingAgentProvider = asRecord(providersRecord[providerId]);
      providersRecord[providerId] = buildProviderEntry(providerId, existingAgentProvider, models);
      catalog.data.providers = providersRecord;
    }

    summary.providers.push({
      provider: providerId,
      modelCount: models.length,
      idsDiscovered: live.ids.size,
      source: live.source,
      notes: live.notes,
    });
  }

  cfg.models = { ...rootModels, providers: rootProviders };

  if (!options.dryRun) {
    await api.runtime.config.writeConfigFile(cfg);
    summary.writes.configUpdated = true;
    for (const catalog of agentCatalogs) {
      await writeJsonFile(catalog.path, catalog.data);
      summary.writes.agentCatalogsUpdated.push(`${catalog.agentId}:${catalog.path}`);
    }

    try {
      const reportPath = path.join(api.runtime.state.resolveStateDir(api.id), LAST_REPORT_FILE);
      await writeJsonFile(reportPath, {
        generatedAt: new Date().toISOString(),
        reason: options.reason ?? "manual",
        summary,
      });
    } catch (error) {
      api.logger.warn(`[model-live-sync] failed to write report: ${String(error)}`);
    }
  }

  return summary;
}

function formatSummary(summary: SyncSummary): string {
  const lines = ["model-live-sync:"];
  for (const provider of summary.providers) {
    lines.push(
      `- ${provider.provider}: ${provider.modelCount} models (${provider.source}, ids=${provider.idsDiscovered})`,
    );
    for (const note of provider.notes) {
      lines.push(`  · ${note}`);
    }
  }
  if (summary.writes.configUpdated) {
    lines.push(`- config updated`);
  }
  if (summary.writes.agentCatalogsUpdated.length > 0) {
    lines.push(`- agent catalogs updated: ${summary.writes.agentCatalogsUpdated.length}`);
  }
  return lines.join("\n");
}

function parseProvidersOption(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export default {
  id: "model-live-sync",
  name: "Model Live Sync",
  description: "Sync model catalogs from provider APIs + models.dev",
  register(api: OpenClawPluginApi) {
    let timer: NodeJS.Timeout | null = null;
    let running = false;

    const syncOnce = async (reason: string, providers?: string[]) => {
      if (running) {
        api.logger.info(`[model-live-sync] skip ${reason}; sync already running`);
        return;
      }
      running = true;
      try {
        const summary = await runSync(api, { providers, reason });
        api.logger.info(formatSummary(summary));
      } catch (error) {
        api.logger.error(
          `[model-live-sync] sync failed (${reason}): ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        running = false;
      }
    };

    api.registerCli(
      ({ program }) => {
        const root = program.command("model-sync").description("Sync model catalogs from live providers");

        root
          .command("sync")
          .description("Run one sync now")
          .option("--provider <id>", "Comma-separated provider ids")
          .option("--dry-run", "Build merged catalog without writing files", false)
          .action(async (opts: { provider?: string; dryRun?: boolean }) => {
            const summary = await runSync(api, {
              providers: parseProvidersOption(opts.provider),
              dryRun: Boolean(opts.dryRun),
              reason: opts.dryRun ? "cli-dry-run" : "cli",
            });
            console.log(formatSummary(summary));
          });
      },
      { commands: ["model-sync"] },
    );

    api.registerService({
      id: "model-live-sync",
      start: async () => {
        const pluginConfig = asRecord(api.pluginConfig);
        const disabled = pluginConfig.enabled === false;
        if (disabled) {
          api.logger.info("[model-live-sync] disabled by plugin config");
          return;
        }
        const providers = asArray<string>(pluginConfig.providers)
          .map((item) => String(item).trim())
          .filter(Boolean);
        const intervalMinutes =
          pickFirstNumber(pluginConfig.intervalMinutes, pluginConfig.interval_hours && Number(pluginConfig.interval_hours) * 60) ??
          360;
        const syncOnStart = pickFirstBoolean(pluginConfig.syncOnStart) ?? true;

        if (syncOnStart) {
          void syncOnce("gateway-start", providers);
        }
        if (intervalMinutes > 0) {
          timer = setInterval(() => {
            void syncOnce("interval", providers);
          }, intervalMinutes * 60_000);
        }
      },
      stop: async () => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      },
    });
  },
};
