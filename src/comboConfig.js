import mongoose from "mongoose";

// The client's reserved model ID for the Combo row. Older clients sent this ID
// without the combo flag; the server must never mistake it for a saved model.
export const COMBO_MODEL_ID = "vups-combo-apex";

export const COMBO_SETTINGS_DEFAULTS = {
  maxWorkingModels: 4,
  autoAvailability: true,
  healthTtlMs: 120000,
  timeoutMs: 60000,
  retries: 0,
  maxConcurrent: 3,
  probeTimeoutMs: 20000
};

// How many working models may join one run. This is the execution depth and it
// is deliberately much smaller than the selection: raising the selection must
// never let a single run fan out across the whole library.
export const COMBO_MAX_WORKING_MODELS = 32;

// The selection and the availability cache live in one document, so the request
// that carries them cannot be larger than the document it becomes. Mongo keeps
// a document under 16 MB, and the body limit follows that ceiling rather than
// an arbitrary model count. The selection itself has no model count to check:
// the user may choose every model the account holds.
export const COMBO_CONFIG_BODY_LIMIT = "16mb";

const SETTINGS_LIMITS = {
  maxWorkingModels: { min: 1, max: COMBO_MAX_WORKING_MODELS },
  healthTtlMs: { min: 15000, max: 1800000 },
  timeoutMs: { min: 5000, max: 300000 },
  retries: { min: 0, max: 2 },
  maxConcurrent: { min: 1, max: 8 },
  probeTimeoutMs: { min: 5000, max: 60000 }
};

const MODEL_KINDS = ["saved", "shared", "vups"];
const AVAILABILITY_STATUSES = ["working", "not_working", "unknown"];

function text(value, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clampInteger(value, fallback, { min, max }) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

export function comboModelKey(descriptor) {
  const kind = MODEL_KINDS.includes(descriptor?.kind) ? descriptor.kind : "saved";
  if (kind === "saved") return `saved:${text(descriptor?.configId, 80)}:${text(descriptor?.model, 200)}`;
  if (kind === "shared") return `shared:${text(descriptor?.model, 200)}`;
  return `vups:${text(descriptor?.model, 200)}`;
}

export function sanitizeSelectedModel(input) {
  if (!input || typeof input !== "object") return null;
  const kind = MODEL_KINDS.includes(input.kind) ? input.kind : "saved";
  const model = text(input.model, 200);
  if (!model) return null;
  const configId = kind === "saved" ? text(input.configId, 80) : "";
  if (kind === "saved" && !configId) return null;
  return {
    key: comboModelKey({ kind, configId, model }),
    kind,
    configId,
    providerId: kind === "saved" ? text(input.providerId, 60) : "",
    provider: text(input.provider, 80) || (kind === "shared" ? "Shared" : kind === "vups" ? "Vups" : "Provider"),
    providerType: text(input.providerType, 40),
    model,
    label: text(input.label, 120) || model,
    // What the model can actually do with a picture. `null` means the
    // capability is not known, and an unknown model is never asked to read
    // one.
    vision: input.vision === true ? true : input.vision === false ? false : null
  };
}

export function normalizeSelectedModels(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of input) {
    const descriptor = sanitizeSelectedModel(entry);
    if (!descriptor || seen.has(descriptor.key)) continue;
    seen.add(descriptor.key);
    result.push(descriptor);
  }
  return result;
}

export function normalizeComboSettings(input) {
  const source = input && typeof input === "object" ? input : {};
  const settings = { ...COMBO_SETTINGS_DEFAULTS };
  if (typeof source.autoAvailability === "boolean") settings.autoAvailability = source.autoAvailability;
  for (const [name, limits] of Object.entries(SETTINGS_LIMITS)) {
    settings[name] = clampInteger(source[name], COMBO_SETTINGS_DEFAULTS[name], limits);
  }
  return settings;
}

export function normalizeAvailability(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of input) {
    const key = text(entry?.key, 300);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({
      key,
      status: AVAILABILITY_STATUSES.includes(entry.status) ? entry.status : "unknown",
      checkedAt: Number.isFinite(Date.parse(entry.checkedAt)) ? new Date(entry.checkedAt) : null,
      reason: text(entry.reason, 60),
      retryable: typeof entry.retryable === "boolean" ? entry.retryable : null,
      providerUpdatedAt: text(entry.providerUpdatedAt, 40)
    });
  }
  return result;
}

const selectedModelSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 300 },
  kind: { type: String, enum: MODEL_KINDS, default: "saved" },
  configId: { type: String, default: "", maxlength: 80 },
  providerId: { type: String, default: "", maxlength: 60 },
  provider: { type: String, default: "", maxlength: 80 },
  providerType: { type: String, default: "", maxlength: 40 },
  model: { type: String, required: true, maxlength: 200 },
  label: { type: String, default: "", maxlength: 120 },
  // What the model can do with a picture. `null` means the capability is not
  // known, and an unknown model is never asked to read one.
  vision: { type: Boolean, default: null }
}, { _id: false });

const comboSettingsSchema = new mongoose.Schema({
  maxWorkingModels: { type: Number, default: COMBO_SETTINGS_DEFAULTS.maxWorkingModels, min: 1, max: COMBO_MAX_WORKING_MODELS },
  autoAvailability: { type: Boolean, default: COMBO_SETTINGS_DEFAULTS.autoAvailability },
  healthTtlMs: { type: Number, default: COMBO_SETTINGS_DEFAULTS.healthTtlMs, min: 15000, max: 1800000 },
  timeoutMs: { type: Number, default: COMBO_SETTINGS_DEFAULTS.timeoutMs, min: 5000, max: 300000 },
  retries: { type: Number, default: COMBO_SETTINGS_DEFAULTS.retries, min: 0, max: 2 },
  maxConcurrent: { type: Number, default: COMBO_SETTINGS_DEFAULTS.maxConcurrent, min: 1, max: 8 },
  probeTimeoutMs: { type: Number, default: COMBO_SETTINGS_DEFAULTS.probeTimeoutMs, min: 5000, max: 60000 }
}, { _id: false });

const availabilitySchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 300 },
  status: { type: String, enum: AVAILABILITY_STATUSES, default: "unknown" },
  checkedAt: { type: Date, default: null },
  reason: { type: String, default: "", maxlength: 60 },
  retryable: { type: Boolean, default: null },
  providerUpdatedAt: { type: String, default: "", maxlength: 40 }
}, { _id: false });

const comboConfigSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
  enabled: { type: Boolean, default: true },
  selected: { type: [selectedModelSchema], default: [] },
  settings: { type: comboSettingsSchema, default: () => ({}) },
  availability: { type: [availabilitySchema], default: [] }
}, { timestamps: true, versionKey: false });

const ComboConfig = mongoose.models.ComboConfig || mongoose.model("ComboConfig", comboConfigSchema);

export function defaultComboConfig(userId) {
  return {
    userId,
    enabled: true,
    selected: [],
    settings: normalizeComboSettings({}),
    availability: [],
    isNew: true
  };
}

export async function comboConfigForUser(userId) {
  const stored = await ComboConfig.findOne({ userId });
  if (!stored) return defaultComboConfig(userId);
  return stored;
}

export function publicComboConfig(config) {
  const settings = normalizeComboSettings(config?.settings);
  return {
    enabled: config?.enabled !== false,
    selected: normalizeSelectedModels(config?.selected),
    settings,
    availability: normalizeAvailability(config?.availability).map(entry => ({
      key: entry.key,
      status: entry.status,
      checkedAt: entry.checkedAt ? entry.checkedAt.toISOString() : null
    })),
    updatedAt: config?.updatedAt ?? null
  };
}

export default ComboConfig;
