// Core pure logic for ST Key Rotator (Browser & Node.js compatible)

import { countsTowardsQuota, parseMinuteLimits, readGeminiFailure } from './gemini-quota.js';

export const DEFAULT_ROTATE_STATUS_CODES = [429, 401, 403];
export const DEFAULT_SAME_KEY_RETRY_STATUS_CODES = [500, 502, 503, 504];
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_DELAY_MS = 300;
export const DEFAULT_PROFILE_ID = '__default__';

export const SOURCE_TO_SECRET_KEY = {
    openai: 'api_key_openai',
    claude: 'api_key_claude',
    openrouter: 'api_key_openrouter',
    google: 'api_key_makersuite',
    makersuite: 'api_key_makersuite',
    vertexai: 'api_key_vertexai',
    deepseek: 'api_key_deepseek',
    xai: 'api_key_xai',
    mistralai: 'api_key_mistralai',
    groq: 'api_key_groq',
    cohere: 'api_key_cohere',
    perplexity: 'api_key_perplexity',
    ai21: 'api_key_ai21',
    custom: 'api_key_custom',
    '01ai': 'api_key_01ai',
    nanogpt: 'api_key_nanogpt',
    aimlapi: 'api_key_aimlapi',
    electronhub: 'api_key_electronhub',
    chutes: 'api_key_chutes',
    pollinations: 'api_key_pollinations',
    zai: 'api_key_zai',
    moonshot: 'api_key_moonshot',
    fireworks: 'api_key_fireworks',
    cometapi: 'api_key_cometapi',
    azure_openai: 'api_key_azure_openai',
};

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Computes the current quota cycle key ("YYYY-MM-DD") where each day resets at 16:00 GMT+8 (08:00 UTC).
 * Subtracting 8 hours from UTC timestamp aligns 08:00 UTC (16:00 GMT+8) with 00:00:00 UTC of that cycle date.
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function getQuotaCycleKey(nowMs = Date.now()) {
    const shifted = new Date(nowMs - 8 * HOUR_MS);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * Returns the UTC timestamp (ms) of the next 16:00 GMT+8 (08:00 UTC) reset.
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
export function getNextResetTimestamp(nowMs = Date.now()) {
    const shifted = new Date(nowMs - 8 * HOUR_MS);
    const nextShiftedMidnight = Date.UTC(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth(),
        shifted.getUTCDate() + 1,
        0, 0, 0, 0,
    );
    return nextShiftedMidnight + 8 * HOUR_MS;
}

/**
 * Strips inline comments outside quotes in a YAML line.
 * @param {string} line
 * @returns {string}
 */
function stripYamlComment(line) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
        } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
            inDouble = !inDouble;
        } else if (ch === '#' && !inSingle && !inDouble) {
            if (i === 0 || /\s/.test(line[i - 1])) {
                return line.slice(0, i);
            }
        }
    }
    return line;
}

/**
 * Unquotes a YAML scalar or key string.
 * @param {string} raw
 * @returns {string}
 */
function unquoteYaml(raw) {
    const trimmed = raw.trim();
    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

/**
 * Parses a YAML scalar value.
 * @param {string} raw
 * @returns {any}
 */
function parseYamlScalar(raw) {
    const val = raw.trim();
    if (val === '' || val === 'null' || val === '~') return null;
    if (val === 'true') return true;
    if (val === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(val)) return Number(val);
    if (val.startsWith('[') && val.endsWith(']')) {
        const inner = val.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(',').map(item => parseYamlScalar(item));
    }
    return unquoteYaml(val);
}

/**
 * Lightweight, zero-dependency YAML subset parser for configuration objects, maps, lists, and scalars.
 * @param {string} text
 * @returns {Record<string, any>}
 */
export function parseSimpleYaml(text) {
    const lines = text.split(/\r?\n/);
    const root = {};
    const stack = [{ indent: -1, container: root, type: 'object', parent: null, parentKey: null }];

    const nonEmptyLines = [];
    for (let i = 0; i < lines.length; i++) {
        const cleaned = stripYamlComment(lines[i]);
        if (!cleaned.trim()) continue;
        const indentMatch = cleaned.match(/^(\s*)/);
        const indent = indentMatch ? indentMatch[1].length : 0;
        nonEmptyLines.push({ indent, content: cleaned.trim(), lineNo: i + 1 });
    }

    for (let idx = 0; idx < nonEmptyLines.length; idx++) {
        const { indent, content, lineNo } = nonEmptyLines[idx];

        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
            stack.pop();
        }

        const top = stack[stack.length - 1];

        if (content.startsWith('- ')) {
            const itemRaw = content.slice(2).trim();
            if (top.type !== 'array') {
                // Convert empty object placeholder into array if parent key had empty value
                if (top.parent && top.parentKey !== null && Object.keys(top.container).length === 0) {
                    const arr = [];
                    top.parent[top.parentKey] = arr;
                    top.container = arr;
                    top.type = 'array';
                } else {
                    throw new Error(`YAML syntax error on line ${lineNo}: unexpected list item`);
                }
            }
            top.container.push(parseYamlScalar(itemRaw));
            continue;
        }

        // Find colon separator outside quotes
        let colonIdx = -1;
        let inSingle = false;
        let inDouble = false;
        for (let i = 0; i < content.length; i++) {
            const ch = content[i];
            if (ch === "'" && !inDouble) inSingle = !inSingle;
            else if (ch === '"' && !inSingle && content[i - 1] !== '\\') inDouble = !inDouble;
            else if (ch === ':' && !inSingle && !inDouble && (i === content.length - 1 || /\s/.test(content[i + 1]))) {
                colonIdx = i;
                break;
            }
        }

        if (colonIdx === -1) {
            throw new Error(`YAML syntax error on line ${lineNo}: expected "key: value"`);
        }

        const key = unquoteYaml(content.slice(0, colonIdx));
        const rest = content.slice(colonIdx + 1).trim();

        if (top.type !== 'object') {
            throw new Error(`YAML syntax error on line ${lineNo}: cannot add key "${key}" to a list`);
        }

        if (rest === '') {
            const nextLine = nonEmptyLines[idx + 1];
            if (nextLine && nextLine.indent > indent) {
                const child = {};
                top.container[key] = child;
                stack.push({ indent, container: child, type: 'object', parent: top.container, parentKey: key });
            } else {
                top.container[key] = {};
            }
        } else {
            top.container[key] = parseYamlScalar(rest);
        }
    }

    return root;
}

/**
 * Parses JSON or YAML quota/retry configuration text.
 * @param {string} rawText
 * @returns {{ ok: boolean, config?: object, error?: string }}
 */
export function parseQuotaConfig(rawText) {
    const trimmed = (rawText || '').trim();
    if (!trimmed) {
        return {
            ok: true,
            config: {
                default_quota: 0,
                models: {},
                keys: {},
            },
        };
    }

    let parsed;
    try {
        if (trimmed.startsWith('{')) {
            parsed = JSON.parse(trimmed);
        } else {
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                parsed = parseSimpleYaml(trimmed);
            }
        }
    } catch (err) {
        return { ok: false, error: err?.message || String(err) };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Config root must be an object/map.' };
    }

    const normalized = {
        default_quota: normalizeQuotaNumber(parsed.default_quota ?? parsed.defaultQuota ?? 0),
        models: {},
        keys: {},
        merge_models: {},
    };
    if (parsed.minute_limits !== undefined) {
        try {
            normalized.minute_limits = parseMinuteLimits(parsed.minute_limits);
        } catch (error) {
            return { ok: false, error: error.message };
        }
    }

    const mergeRaw = parsed.merge_models ?? parsed.mergeModels ?? parsed.model_groups;
    if (mergeRaw && typeof mergeRaw === 'object' && !Array.isArray(mergeRaw)) {
        for (const [groupOrAlias, target] of Object.entries(mergeRaw)) {
            if (Array.isArray(target)) {
                for (const m of target) {
                    if (m !== null && m !== undefined && String(m).trim()) {
                        normalized.merge_models[String(m).trim()] = String(groupOrAlias).trim();
                    }
                }
            } else if (typeof target === 'string' && target.trim()) {
                normalized.merge_models[String(groupOrAlias).trim()] = target.trim();
            }
        }
    }

    if (parsed.models && typeof parsed.models === 'object') {
        for (const [modelName, val] of Object.entries(parsed.models)) {
            normalized.models[String(modelName)] = normalizeQuotaNumber(val);
        }
    }

    if (parsed.keys && typeof parsed.keys === 'object') {
        for (const [keyId, keyCfg] of Object.entries(parsed.keys)) {
            if (typeof keyCfg === 'number') {
                normalized.keys[String(keyId)] = { default: normalizeQuotaNumber(keyCfg) };
            } else if (keyCfg && typeof keyCfg === 'object') {
                const entry = {};
                for (const [m, val] of Object.entries(keyCfg)) {
                    entry[String(m)] = normalizeQuotaNumber(val);
                }
                normalized.keys[String(keyId)] = entry;
            }
        }
    }

    const rotateCodesRaw = parsed.rotate_status_codes ?? parsed.retry_status_codes;
    if (Array.isArray(rotateCodesRaw)) {
        normalized.rotate_status_codes = rotateCodesRaw
            .map(n => parseInt(n, 10))
            .filter(n => Number.isInteger(n) && n >= 100 && n <= 599);
    }
    if (Array.isArray(parsed.same_key_retry_status_codes)) {
        normalized.same_key_retry_status_codes = parsed.same_key_retry_status_codes
            .map(n => parseInt(n, 10))
            .filter(n => Number.isInteger(n) && n >= 100 && n <= 599);
    }
    if (Array.isArray(parsed.count_error_status_codes)) {
        normalized.count_error_status_codes = parsed.count_error_status_codes
            .map(n => parseInt(n, 10))
            .filter(n => Number.isInteger(n) && n >= 100 && n <= 599);
    }
    if (parsed.max_retries !== undefined) {
        normalized.max_retries = Math.max(0, parseInt(parsed.max_retries, 10) || 0);
    }
    if (parsed.retry_delay_ms !== undefined) {
        normalized.retry_delay_ms = Math.max(0, parseInt(parsed.retry_delay_ms, 10) || 0);
    }

    return { ok: true, config: normalized };
}

function normalizeQuotaNumber(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.floor(num);
}

/**
 * Resolves the canonical usage bucket key for a model, applying `merge_models` if configured.
 * @param {object|null|undefined} config
 * @param {string} model
 * @returns {string}
 */
export function resolveUsageModelKey(config, model) {
    const raw = model || '__default_model__';
    if (config?.merge_models && typeof config.merge_models[raw] === 'string' && config.merge_models[raw]) {
        return config.merge_models[raw];
    }
    return raw;
}

export function getGeminiMinuteLimits(config, model) {
    const bucket = resolveUsageModelKey(config, model);
    const limits = config?.minute_limits;
    const modelLimits = Object.hasOwn(limits?.models ?? {}, bucket) ? limits.models[bucket] : undefined;
    return {
        bucket,
        rpm: modelLimits?.rpm ?? limits?.default?.rpm ?? 0,
        tpm: modelLimits?.tpm ?? limits?.default?.tpm ?? 0,
    };
}

/**
 * Resolves the effective daily quota for a given (apiKey, model).
 * Priority:
 *  1. config.keys[apiKey][model] / config.keys[apiKey][mergedGroup]
 *  2. config.keys[apiKey].default
 *  3. config.models[model] / config.models[mergedGroup]
 *  4. config.default_quota
 * Returns 0 if unlimited.
 * @param {object} config
 * @param {string} apiKey
 * @param {string} model
 * @returns {number}
 */
export function getEffectiveQuota(config, apiKey, model) {
    if (!config) return 0;
    const mergedKey = resolveUsageModelKey(config, model);
    const keyCfg = config.keys?.[apiKey];
    if (keyCfg && typeof keyCfg === 'object') {
        if (model && typeof keyCfg[model] === 'number') {
            return keyCfg[model];
        }
        if (mergedKey && mergedKey !== model && typeof keyCfg[mergedKey] === 'number') {
            return keyCfg[mergedKey];
        }
        if (typeof keyCfg.default === 'number') {
            return keyCfg.default;
        }
    }
    if (model && typeof config.models?.[model] === 'number') {
        return config.models[model];
    }
    if (mergedKey && mergedKey !== model && typeof config.models?.[mergedKey] === 'number') {
        return config.models[mergedKey];
    }
    return typeof config.default_quota === 'number' ? config.default_quota : 0;
}

/**
 * Ensures the usageStore is aligned with the current 16:00 GMT+8 cycle.
 * Resets counts if the cycle has rolled over.
 * @param {object} usageStore
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function syncUsageCycle(usageStore, nowMs = Date.now()) {
    const currentCycle = getQuotaCycleKey(nowMs);
    if (!usageStore || typeof usageStore !== 'object') {
        return { cycleKey: currentCycle, counts: {} };
    }
    if (usageStore.cycleKey !== currentCycle) {
        usageStore.cycleKey = currentCycle;
        usageStore.counts = {};
    }
    if (!usageStore.counts || typeof usageStore.counts !== 'object') {
        usageStore.counts = {};
    }
    return usageStore;
}

/**
 * Gets the current cycle request count for (apiKey, model).
 * @param {object} usageStore
 * @param {string} apiKey
 * @param {string} model
 * @param {number} [nowMs=Date.now()]
 * @param {object|null} [config=null]
 * @returns {number}
 */
export function getUsageCount(usageStore, apiKey, model, nowMs = Date.now(), config = null) {
    const synced = syncUsageCycle(usageStore, nowMs);
    const modelKey = resolveUsageModelKey(config, model);
    return synced.counts?.[apiKey]?.[modelKey] || 0;
}

/**
 * Increments the request count for (apiKey, model) in the current 16:00 GMT+8 cycle.
 * Should be called whenever an HTTP 2xx response is received.
 * @param {object} usageStore
 * @param {string} apiKey
 * @param {string} model
 * @param {number} [nowMs=Date.now()]
 * @param {object|null} [config=null]
 * @returns {number} New count
 */
export function recordSuccessUsage(usageStore, apiKey, model, nowMs = Date.now(), config = null) {
    const synced = syncUsageCycle(usageStore, nowMs);
    const modelKey = resolveUsageModelKey(config, model);
    if (!synced.counts[apiKey]) {
        synced.counts[apiKey] = {};
    }
    const next = (synced.counts[apiKey][modelKey] || 0) + 1;
    synced.counts[apiKey][modelKey] = next;
    return next;
}

/**
 * Checks whether (apiKey, model) has reached its configured daily quota.
 * @param {object} usageStore
 * @param {object} config
 * @param {string} apiKey
 * @param {string} model
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
export function isQuotaReached(usageStore, config, apiKey, model, nowMs = Date.now()) {
    const quota = getEffectiveQuota(config, apiKey, model);
    if (quota <= 0) return false;
    return getUsageCount(usageStore, apiKey, model, nowMs, config) >= quota;
}

/**
 * Summarizes configured model/group quotas aggregated across all keys in a profile.
 * @param {object} params
 * @param {string[]} params.keys
 * @param {object} params.usageStore
 * @param {object} params.config
 * @param {number} [params.nowMs=Date.now()]
 * @returns {Array<{ bucket: string, members: string[], totalUsed: number, totalQuota: number, hasUnlimited: boolean }>}
 */
export function summarizeConfiguredModelsQuota({ keys = [], usageStore, config, nowMs = Date.now() }) {
    if (!config) return [];

    const bucketMembers = new Map();
    const ensureBucket = (bucket) => {
        if (!bucket || bucket === 'default') return;
        if (!bucketMembers.has(bucket)) {
            bucketMembers.set(bucket, new Set());
        }
    };

    for (const modelName of Object.keys(config.models || {})) {
        const bucket = resolveUsageModelKey(config, modelName);
        ensureBucket(bucket);
        if (bucket !== modelName) {
            bucketMembers.get(bucket).add(modelName);
        }
    }

    for (const [alias, target] of Object.entries(config.merge_models || {})) {
        ensureBucket(target);
        if (alias !== target) {
            bucketMembers.get(target).add(alias);
        }
    }

    for (const keyCfg of Object.values(config.keys || {})) {
        if (!keyCfg || typeof keyCfg !== 'object') continue;
        for (const modelName of Object.keys(keyCfg)) {
            if (modelName === 'default') continue;
            const bucket = resolveUsageModelKey(config, modelName);
            ensureBucket(bucket);
            if (bucket !== modelName) {
                bucketMembers.get(bucket).add(modelName);
            }
        }
    }

    const results = [];
    for (const [bucket, membersSet] of bucketMembers.entries()) {
        let totalUsed = 0;
        let totalQuota = 0;
        let hasUnlimited = false;

        for (const apiKey of keys) {
            if (!apiKey) continue;
            totalUsed += getUsageCount(usageStore, apiKey, bucket, nowMs, config);
            const q = getEffectiveQuota(config, apiKey, bucket);
            if (q <= 0) {
                hasUnlimited = true;
            } else {
                totalQuota += q;
            }
        }

        results.push({
            bucket,
            members: Array.from(membersSet),
            totalUsed,
            totalQuota,
            hasUnlimited,
        });
    }

    return results;
}

/**
 * Selects the next usable API key, skipping quota-exhausted keys and excluded keys.
 * @param {object} params
 * @param {string[]} params.keys
 * @param {number} params.currentIndex
 * @param {'round-robin'|'on-error-or-quota'} [params.strategy='round-robin']
 * @param {boolean} [params.forceAdvance=false]
 * @param {object} params.usageStore
 * @param {object} params.config
 * @param {string} params.model
 * @param {Set<string>} [params.excludeKeys]
 * @param {number} [params.nowMs=Date.now()]
 * @returns {{ key: string, index: number, rotated: boolean } | null}
 */
export function selectNextKey({
    keys,
    currentIndex = 0,
    strategy = 'round-robin',
    forceAdvance = false,
    usageStore,
    config,
    model,
    excludeKeys = new Set(),
    nowMs = Date.now(),
}) {
    if (!Array.isArray(keys) || keys.length === 0) return null;

    const len = keys.length;
    const safeCurrent = ((currentIndex % len) + len) % len;
    const shouldAdvance = forceAdvance || strategy === 'round-robin';
    const startIdx = shouldAdvance ? (safeCurrent + 1) % len : safeCurrent;

    for (let offset = 0; offset < len; offset++) {
        const idx = (startIdx + offset) % len;
        const candidate = keys[idx];
        if (!candidate) continue;
        if (excludeKeys.has(candidate)) continue;
        if (isQuotaReached(usageStore, config, candidate, model, nowMs)) continue;
        return {
            key: candidate,
            index: idx,
            rotated: idx !== safeCurrent,
        };
    }

    return null;
}

/**
 * Creates default settings for a single Connection Profile.
 * @returns {object}
 */
export function createDefaultProfileSettings() {
    return {
        enabled: true,
        keys: [],
        currentKeyIndex: 0,
        rotationMode: 'round-robin', // 'round-robin' | 'on-error-or-quota'
        rotateStatusCodes: [...DEFAULT_ROTATE_STATUS_CODES],
        sameKeyRetryStatusCodes: [...DEFAULT_SAME_KEY_RETRY_STATUS_CODES],
        countErrorStatusCodes: [],
        maxRetries: DEFAULT_MAX_RETRIES,
        retryDelayMs: DEFAULT_RETRY_DELAY_MS,
        quotaConfigText: [
            '# Daily quota per key per model (resets daily at 16:00 GMT+8)',
            '# 0 means unlimited',
            'default_quota: 0',
            'models:',
            '  # gemini-2.5-pro: 50',
            '  # gemini-2.5-flash: 500',
            'keys:',
            '  # "your-api-key":',
            '  #   gemini-2.5-pro: 100',
            '# Gemini rolling 60-second limits (0 means disabled)',
            '# minute_limits:',
            '#   models:',
            '#     your-gemini-model:',
            '#       rpm: 0',
            '#       tpm: 0',
        ].join('\n'),
        parsedQuotaConfig: {
            default_quota: 0,
            models: {},
            keys: {},
        },
    };
}

/**
 * Ensures root extension settings and returns the specified profile's settings object.
 * @param {object} rootSettings
 * @param {string} [profileId=DEFAULT_PROFILE_ID]
 * @returns {object}
 */
export function ensureProfileSettings(rootSettings, profileId = DEFAULT_PROFILE_ID) {
    if (!rootSettings.profiles || typeof rootSettings.profiles !== 'object') {
        rootSettings.profiles = {};
    }
    const id = profileId || DEFAULT_PROFILE_ID;
    if (!rootSettings.profiles[id]) {
        rootSettings.profiles[id] = createDefaultProfileSettings();
    } else {
        const def = createDefaultProfileSettings();
        const p = rootSettings.profiles[id];
        if (typeof p.enabled !== 'boolean') p.enabled = def.enabled;
        if (!Array.isArray(p.keys)) p.keys = [];
        if (typeof p.currentKeyIndex !== 'number') p.currentKeyIndex = 0;
        if (!['round-robin', 'on-error-or-quota'].includes(p.rotationMode)) p.rotationMode = def.rotationMode;
        if (!Array.isArray(p.rotateStatusCodes)) {
            p.rotateStatusCodes = Array.isArray(p.retryStatusCodes)
                ? [...p.retryStatusCodes]
                : [...def.rotateStatusCodes];
        }
        if (!Array.isArray(p.sameKeyRetryStatusCodes)) {
            p.sameKeyRetryStatusCodes = [...def.sameKeyRetryStatusCodes];
        }
        if (!Array.isArray(p.countErrorStatusCodes)) {
            p.countErrorStatusCodes = [];
        }
        if (typeof p.maxRetries !== 'number') p.maxRetries = def.maxRetries;
        if (typeof p.retryDelayMs !== 'number') p.retryDelayMs = def.retryDelayMs;
        if (typeof p.quotaConfigText !== 'string') p.quotaConfigText = def.quotaConfigText;
        if (!p.parsedQuotaConfig || typeof p.parsedQuotaConfig !== 'object') {
            const parsed = parseQuotaConfig(p.quotaConfigText);
            p.parsedQuotaConfig = parsed.ok ? parsed.config : def.parsedQuotaConfig;
        }
    }
    if (!rootSettings.usage || typeof rootSettings.usage !== 'object') {
        rootSettings.usage = { cycleKey: getQuotaCycleKey(), counts: {} };
    }
    return rootSettings.profiles[id];
}

/**
 * Parses comma/space separated HTTP status codes string into a sorted unique integer array.
 * @param {string} raw
 * @returns {number[]}
 */
export function parseStatusCodesInput(raw) {
    if (!raw || typeof raw !== 'string') return [];
    const set = new Set();
    for (const part of raw.split(/[\s,;]+/)) {
        const code = parseInt(part.trim(), 10);
        if (Number.isInteger(code) && code >= 100 && code <= 599) {
            set.add(code);
        }
    }
    return Array.from(set).sort((a, b) => a - b);
}

/**
 * Masks an API key for display (e.g. sk-abc...wxyz).
 * @param {string} key
 * @returns {string}
 */
export function maskApiKey(key) {
    if (!key) return '';
    if (key.length <= 10) return `${key.slice(0, 2)}***${key.slice(-2)}`;
    return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/**
 * Generates a deterministic, non-reversible fingerprint label for an API key
 * so we can deduplicate entries in SillyTavern's secret vault without exposing the key.
 * @param {string} key
 * @returns {string}
 */
export function getKeyFingerprint(key) {
    if (!key) return 'stkr_empty';
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    const hex = (hash >>> 0).toString(16).padStart(8, '0');
    const tail = key.length >= 4 ? key.slice(-4) : key;
    return `stkr_${hex}_${tail}`;
}

export function getQuotaCountErrorCodes(profile) {
    const configured = profile.parsedQuotaConfig?.count_error_status_codes;
    return Array.isArray(configured) ? configured : (profile.countErrorStatusCodes || []);
}

/**
 * Executes a fetch with automatic key rotation, quota enforcement, HTTP 2xx usage counting,
 * and automatic retry on configured HTTP status codes.
 * @param {object} options
 * @param {Function} options.originalFetch
 * @param {RequestInfo|URL} options.input
 * @param {RequestInit} [options.init]
 * @param {Function} options.getProfileContext - returns { enabled, profile, usageStore, secretKey, model, save }
 * @param {Function} options.applySecretKey - async (secretKey, apiKey) => vault entry ID
 * @param {Function} [options.prepareRequest] - (init, apiKey, vaultId) => RequestInit
 * @param {Function} [options.onAllQuotaExhausted] - (model) => void
 * @param {Function} [options.onAllGeminiQuotasExhausted] - ({ hasDailyQuota }) => void
 * @param {Function} [options.onInputExceedsTpm] - () => void
 * @param {Function} [options.onStatusUpdate] - () => void
 * @param {Function} [options.sleep] - async (ms) => void
 * @param {Function} [options.now] - () => number
 * @returns {Promise<Response>}
 */
export async function executeWithKeyRotation({
    originalFetch,
    input,
    init,
    getProfileContext,
    applySecretKey,
    prepareRequest,
    reloadUsageStore,
    commitUsageIncrement,
    onAllQuotaExhausted,
    onRetryNotification,
    onGeminiQuotaExhausted,
    onAllGeminiQuotasExhausted,
    onInputExceedsTpm,
    onStatusUpdate,
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now(),
}) {
    const ctx = getProfileContext();
    if (!ctx || !ctx.enabled || !ctx.profile || !Array.isArray(ctx.profile.keys) || ctx.profile.keys.length === 0) {
        return originalFetch(input, init);
    }

    const { profile, usageStore, secretKey, model, save } = ctx;
    const config = profile.parsedQuotaConfig || { default_quota: 0, models: {}, keys: {} };
    const rotateCodes = new Set(
        Array.isArray(config.rotate_status_codes) && config.rotate_status_codes.length > 0
            ? config.rotate_status_codes
            : (profile.rotateStatusCodes || DEFAULT_ROTATE_STATUS_CODES),
    );
    const sameKeyRetryCodes = new Set(
        Array.isArray(config.same_key_retry_status_codes)
            ? config.same_key_retry_status_codes
            : (profile.sameKeyRetryStatusCodes || DEFAULT_SAME_KEY_RETRY_STATUS_CODES),
    );
    const countErrorCodes = getQuotaCountErrorCodes(profile);
    const maxRetries = typeof config.max_retries === 'number' ? config.max_retries : (profile.maxRetries ?? DEFAULT_MAX_RETRIES);
    const retryDelayMs = typeof config.retry_delay_ms === 'number' ? config.retry_delay_ms : (profile.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);

    const triedKeys = new Set();
    const quotaLimitedKeys = new Map();
    let activeUsageStore = usageStore;
    let lastResponse = null;
    let shouldRotateNext = false;
    let lastRotateStatusCode = null;
    let quotaKinds = [];
    let skipKey = false;
    let rotateRetryCount = 0;
    let currentKey = null;
    let attempt = 0;

    function finishQuotaResponse() {
        const checkedAt = now();
        const limits = profile.keys.map(key =>
            quotaLimitedKeys.get(key) ?? (isQuotaReached(activeUsageStore, config, key, model, checkedAt) ? ['RPD'] : []));
        if (quotaLimitedKeys.size > 0 && limits.every(kinds => kinds.length > 0)) {
            onAllGeminiQuotasExhausted?.({ hasDailyQuota: limits.some(kinds => kinds.includes('RPD')) });
        } else if (!skipKey && quotaKinds.length) {
            onGeminiQuotaExhausted?.(quotaKinds, lastResponse);
        }
        return lastResponse;
    }

    for (;;) {
        if (init?.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        if (!currentKey || shouldRotateNext) {
            if (typeof reloadUsageStore === 'function') {
                const reloaded = await reloadUsageStore();
                if (reloaded && typeof reloaded === 'object') {
                    activeUsageStore = reloaded;
                }
            }

            const selection = selectNextKey({
                keys: profile.keys,
                currentIndex: profile.currentKeyIndex,
                strategy: lastResponse ? 'round-robin' : profile.rotationMode,
                forceAdvance: shouldRotateNext,
                usageStore: activeUsageStore,
                config,
                model,
                excludeKeys: triedKeys,
                nowMs: now(),
            });

            if (!selection) {
                if (!lastResponse) {
                    if (typeof onAllQuotaExhausted === 'function') {
                        onAllQuotaExhausted(model);
                    }
                    return new Response(
                        JSON.stringify({
                            error: {
                                message: `All API keys have reached their daily quota for model "${model || 'default'}".`,
                                type: 'quota_exhausted',
                            },
                        }),
                        {
                            status: 429,
                            statusText: 'Too Many Requests (All Keys Quota Exhausted)',
                            headers: { 'Content-Type': 'application/json' },
                        },
                    );
                }
                return finishQuotaResponse();
            }

            currentKey = selection.key;
            profile.currentKeyIndex = selection.index;

            if (shouldRotateNext && !skipKey && typeof onRetryNotification === 'function') {
                rotateRetryCount += 1;
                onRetryNotification({
                    type: 'rotate',
                    statusCode: lastRotateStatusCode,
                    ...(quotaKinds.length ? { quotaKinds } : {}),
                    attempt,
                    maxRetries,
                    keyRetryIndex: rotateRetryCount,
                    keyMax: Math.max(1, profile.keys.length - 1),
                    nextKey: currentKey,
                });
            }

            if (typeof save === 'function') {
                save();
            }
            if (typeof onStatusUpdate === 'function') {
                onStatusUpdate();
            }
        }

        const vaultId = secretKey && typeof applySecretKey === 'function'
            ? await applySecretKey(secretKey, currentKey)
            : undefined;
        const attemptInit = prepareRequest ? prepareRequest(init, currentKey, vaultId) : init;
        init?.signal?.throwIfAborted();
        // Keep the original error body available when no usable key remains.
        if (lastResponse) await lastResponse.body?.cancel();
        const response = await originalFetch(input, attemptInit);
        const receivedAt = now();
        lastResponse = response;
        const upstream = Number(response.headers.get('X-ST-Upstream-Status'));
        const status = Number.isInteger(upstream) && upstream >= 400 && upstream <= 599 ? upstream : response.status;
        const failure = status >= 400 && secretKey === SOURCE_TO_SECRET_KEY.google
            ? await readGeminiFailure(response, status)
            : null;
        quotaKinds = failure?.quotaKinds ?? [];
        if (failure?.inputTooLarge) {
            onInputExceedsTpm?.();
            return response;
        }
        const generationSkipped = failure?.generationSkipped;
        const shouldCountUsage = !generationSkipped && countsTowardsQuota(status, countErrorCodes);

        if (shouldCountUsage) {
            const modelKey = resolveUsageModelKey(config, model);
            if (typeof commitUsageIncrement === 'function') {
                await commitUsageIncrement(currentKey, modelKey, receivedAt);
            } else {
                recordSuccessUsage(usageStore, currentKey, model, receivedAt, config);
            }
            if (typeof save === 'function') {
                save();
            }
            if (typeof onStatusUpdate === 'function') {
                onStatusUpdate();
            }
        }

        if (status >= 200 && status < 300) {
            return response;
        }

        if (quotaKinds.length) quotaLimitedKeys.set(currentKey, quotaKinds);
        else quotaLimitedKeys.delete(currentKey);
        skipKey = generationSkipped && quotaKinds.length > 0;
        const shouldRotate = skipKey || rotateCodes.has(status);
        const shouldRetrySameKey = !shouldRotate && sameKeyRetryCodes.has(status);

        if ((!shouldRotate && !shouldRetrySameKey) || (!skipKey && attempt >= maxRetries)) {
            return finishQuotaResponse();
        }

        if (shouldRotate) {
            triedKeys.add(currentKey);
            shouldRotateNext = true;
            lastRotateStatusCode = status;
        } else {
            // 5xx or same-key retry: keep currentKey, do NOT rotate
            shouldRotateNext = false;
            if (typeof onRetryNotification === 'function') {
                onRetryNotification({
                    type: 'same-key',
                    statusCode: status,
                    ...(quotaKinds.length ? { quotaKinds } : {}),
                    attempt: attempt + 1,
                    maxRetries,
                });
            }
        }

        if (skipKey) continue;
        attempt += 1;
        if (retryDelayMs > 0) {
            await sleep(retryDelayMs);
        }
    }
}
