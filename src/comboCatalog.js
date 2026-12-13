import ProviderConfig from "./providerConfig.js";
import { decryptSecret } from "./encryption.js";
import { listProviderModels } from "./providerClient.js";
import { sharedModelStatus } from "./sharedModel.js";
import { VUPS_MODEL_ID, VUPS_MODEL_NAME, vupsProviderForChat } from "./vupsGalax.js";
import { comboConfigForUser, comboModelKey } from "./comboConfig.js";

/**
 * What the account's own provider says about its models.
 *
 * The provider's model list is the only place that knows whether one of them
 * can read a picture, so it is asked once for the active configuration. A
 * provider that cannot be reached leaves the capability unknown, and an
 * unknown model is never asked to read one.
 */
async function providerVisionForActiveConfig(config) {
  const flags = new Map();
  try {
    if (!config?.active) return flags;
    const apiKey = config.encryptedApiKey ? decryptSecret(config.encryptedApiKey) : "";
    if (!apiKey) return flags;
    const models = await listProviderModels({
      baseUrl: config.baseUrl,
      apiKey,
      providerType: config.providerType || "openai_compatible",
      authMode: config.authMode,
      openapiBaseUrl: config.openapiBaseUrl
    });
    for (const model of models) {
      if (!model?.id) continue;
      flags.set(model.id, model.vision === true ? true : model.vision === false ? false : null);
    }
  } catch {
    /* An unreachable provider leaves the capability unknown. */
  }
  return flags;
}

function savedModelRows(config, visionByKey = new Map(), providerVision = new Map()) {
  const rows = [];
  const seen = new Set();
  const candidates = [
    config.defaultModel,
    config.model,
    ...(Array.isArray(config.models) ? config.models : []),
    ...(Array.isArray(config.freeModels) ? config.freeModels : [])
  ];
  for (const candidate of candidates) {
    const model = typeof candidate === "string" ? candidate.trim() : "";
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const key = comboModelKey({ kind: "saved", configId: config.configId, model });
    rows.push({
      key,
      kind: "saved",
      configId: config.configId,
      providerId: config.providerId,
      provider: config.provider,
      providerType: config.providerType || "openai_compatible",
      model,
      label: model,
      group: config.provider,
      capabilities: config.modelCapabilities?.[model] && typeof config.modelCapabilities[model] === "object"
        ? config.modelCapabilities[model]
        : null,
      contextLength: Number.isFinite(config.modelCapabilities?.[model]?.contextLength)
        ? config.modelCapabilities[model].contextLength
        : null,
      // What this model can do with a picture, as the account recorded it.
      // Unknown stays unknown: an unknown model is never asked to read one.
      vision:
        visionByKey.get(key) === true
          ? true
          : visionByKey.get(key) === false
            ? false
            : providerVision.get(model) === true
              ? true
              : providerVision.get(model) === false
                ? false
                : null,
      available: true
    });
  }
  return rows;
}

function vupsRow() {
  try {
    const provider = vupsProviderForChat();
    if (!provider?.baseUrl || !provider?.apiKey) return null;
  } catch {
    return null;
  }
  return {
    key: comboModelKey({ kind: "vups", model: VUPS_MODEL_ID }),
    kind: "vups",
    configId: "",
    providerId: "",
    provider: "Vups",
    providerType: "openai_compatible",
    model: VUPS_MODEL_ID,
    label: VUPS_MODEL_NAME,
    group: "Vups",
    vision: false,
    available: true
  };
}

export async function comboCatalogForUser(userId, { offset = 0, limit = 0, query = "", provider = "" } = {}) {
  const [configs, shared, vups, combo] = await Promise.all([
    ProviderConfig.find({ userId }).select("+encryptedApiKey").sort({ active: -1, updatedAt: -1 }).lean(),
    sharedModelStatus().catch(() => null),
    Promise.resolve(vupsRow()),
    comboConfigForUser(userId).catch(() => null)
  ]);
  // The account's own selection remembers what each of its models can do, so
  // the catalogue does not have to guess.
  const visionByKey = new Map(
    (Array.isArray(combo?.selected) ? combo.selected : []).map(entry => [entry.key, entry.vision])
  );
  const activeConfig = configs.find(config => config.active) || null;
  const providerVision = await providerVisionForActiveConfig(activeConfig);

  const models = [];
  const seen = new Set();
  for (const config of configs) {
    if (config.enabled === false) continue;
    for (const row of savedModelRows(config, visionByKey, providerVision)) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      models.push(row);
    }
  }

  const sharedModels = Array.isArray(shared?.models) ? shared.models : [];
  for (const entry of sharedModels) {
    const model = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!model) continue;
    const key = comboModelKey({ kind: "shared", model });
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({
      key,
      kind: "shared",
      configId: "",
      providerId: "",
      provider: shared?.provider === "ollama" ? "Ollama" : "OpenRouter",
      providerType: "openai_compatible",
      model,
      label: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : model,
      group: "Shared · Free",
      vision: entry.vision === true,
      capabilities: entry.capabilities && typeof entry.capabilities === "object" ? entry.capabilities : null,
      contextLength: Number.isFinite(entry.contextLength) ? entry.contextLength : (entry.capabilities?.contextLength ?? null),
      available: entry.available !== false,
      sharedStatus: shared?.status ?? "unknown"
    });
  }

  if (vups && !seen.has(vups.key)) models.push(vups);

  // The catalogue can hold thousands of models, so it is filtered and paged
  // before it is sent. Every model that matches is still named by `keys`, so a
  // client can check the whole library without holding every record.
  const term = String(query || "").trim().toLowerCase();
  const providerName = String(provider || "").trim();
  const matching = models.filter(model => {
    if (providerName && model.provider !== providerName) return false;
    if (!term) return true;
    return [model.label, model.model, model.provider]
      .some(value => String(value || "").toLowerCase().includes(term));
  });

  const counts = new Map();
  for (const model of matching) {
    const name = String(model.provider || "").trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const providers = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ provider: name, count }));

  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const size = Math.max(0, Math.floor(Number(limit) || 0));
  const page = size > 0 ? matching.slice(start, start + size) : matching.slice(start);

  return {
    models: page,
    total: matching.length,
    offset: start,
    limit: size,
    keys: matching.map(model => model.key),
    providers,
    sharedStatus: shared
      ? { provider: shared.provider, status: shared.status, available: shared.available === true }
      : { provider: "unavailable", status: "unavailable", available: false },
    generatedAt: new Date().toISOString()
  };
}

export function descriptorFromCatalog(catalog, key) {
  if (!key) return null;
  return catalog.models.find(model => model.key === key) || null;
}
