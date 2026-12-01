import {
    DEFAULT_PROFILE_ID,
    SOURCE_TO_SECRET_KEY,
    ensureProfileSettings,
    executeWithKeyRotation,
    getGeminiMinuteLimits,
    getKeyFingerprint,
    getQuotaCountErrorCodes,
    getQuotaCycleKey,
    recordSuccessUsage,
    selectNextKey,
    syncUsageCycle,
} from './core.js';
import { buildGeminiRequestHeaders } from './gemini-quota.js';
import { mountExtensionUI, renderPanel } from './ui.js';

const MODULE_NAME = 'st_key_rotator';
const SHARED_USAGE_STORAGE_KEY = 'st_key_rotator_shared_usage_v1';
const ROTATION_SCOPE = Symbol.for('st-key-rotator.request-scope');
const ROTATION_FETCH = Symbol.for('st-key-rotator.fetch-with-transport');
const LOCAL_REPLAY = Symbol.for('bg-gen.cached-replay');
const GENERATION_PATHS = new Set(['/api/backends/chat-completions/generate', '/api/backends/text-completions/generate']);
const PLUGIN_BASE = '/api/plugins/st-key-rotator';
let pluginAvailable = null; // null = unknown, true/false cached after check (re-checked on errors)
let fetchPatched = false;
let originalFetchRef = globalThis.fetch.bind(globalThis);
const activeToasts = { retry: null, localQuota: null };

function formatStatusPrefix(statusCode, quotaKinds) {
    if (statusCode === 503) return 'API 服务负载高';
    if (quotaKinds?.length) return `Gemini ${quotaKinds.join('/')} 配额已达上限`;
    if (statusCode === 429) return '模型/密钥用量已达上限';
    return `API KEY 错误(${statusCode})`;
}

function showReplacingToast(level, message, group = 'retry') {
    const t = globalThis.toastr;
    if (!t) return;
    const previous = activeToasts[group];
    if (previous) {
        try {
            t.clear?.(previous, { force: true });
        } catch {
            previous.remove?.();
        }
        activeToasts[group] = null;
    }
    const fn = t[level];
    if (typeof fn === 'function') {
        activeToasts[group] = fn.call(t, message, 'ST Key Rotator') || null;
    }
}

export function getContextSafe() {
    return globalThis.SillyTavern?.getContext?.() || null;
}

export function getRootSettings() {
    const ctx = getContextSafe();
    if (!ctx) return { profiles: {}, usage: { cycleKey: getQuotaCycleKey(), counts: {} } };
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = {
            profiles: {},
            usage: { cycleKey: getQuotaCycleKey(), counts: {} },
        };
    }
    return ctx.extensionSettings[MODULE_NAME];
}

export function saveSettings() {
    const ctx = getContextSafe();
    if (typeof ctx?.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

export function getCurrentProfileInfo() {
    const ctx = getContextSafe();
    const cm = ctx?.extensionSettings?.connectionManager;
    let id = cm?.selectedProfile || '';
    let name = '';

    if (!id) {
        const selectEl = document.getElementById('connection_profiles');
        if (selectEl && selectEl.value) {
            id = selectEl.value;
            name = selectEl.selectedOptions?.[0]?.textContent?.trim() || id;
        }
    }

    if (id && Array.isArray(cm?.profiles)) {
        const found = cm.profiles.find(p => p.id === id || p.name === id);
        if (found) {
            name = found.name || found.id || id;
        }
    }

    if (!id) {
        return { id: DEFAULT_PROFILE_ID, name: 'Default (未绑定 Profile)' };
    }
    return { id: String(id), name: name || String(id) };
}

function getCurrentModelForSource(source, oai) {
    if (!oai) return '';
    const map = {
        openai: oai.openai_model,
        claude: oai.claude_model,
        openrouter: oai.openrouter_model,
        google: oai.google_model,
        makersuite: oai.google_model,
        vertexai: oai.vertexai_model,
        deepseek: oai.deepseek_model,
        xai: oai.xai_model,
        mistralai: oai.mistralai_model,
        groq: oai.groq_model,
        cohere: oai.cohere_model,
        perplexity: oai.perplexity_model,
        custom: oai.custom_model,
    };
    return map[source] || oai.model || '';
}

export function getActiveSourceAndModel(parsedBody = null) {
    const ctx = getContextSafe();
    const oai = ctx?.chatCompletionSettings || globalThis.oai_settings || {};
    const source = parsedBody?.chat_completion_source || oai.chat_completion_source || '';
    const model = parsedBody?.model || getCurrentModelForSource(source, oai) || '';
    const providerKeyId = SOURCE_TO_SECRET_KEY[source] || (source ? ['api', 'key', source].join('_') : '');
    return { source, model, secretKey: providerKeyId };
}

const vaultIdCache = new Map();

function buildJsonHeaders(ctx) {
    const base = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    return {
        ...base,
        'Content-Type': 'application/json',
    };
}

async function readVaultEntries(ctx, targetKeyId) {
    const res = await originalFetchRef('/api/secrets/read', { method: 'POST', headers: buildJsonHeaders(ctx) });
    if (!res.ok) throw new Error(`读取 SillyTavern 密钥库失败 (HTTP ${res.status})`);
    const data = await res.json();
    return data[targetKeyId] ?? [];

}

async function viewVaultEntries(ctx, targetKeyId) {
    try {
        const res = await originalFetchRef(['/api', 'secrets', 'view'].join('/'), {
            method: 'POST',
            headers: buildJsonHeaders(ctx),
        });
        if (!res.ok) return null;
        const data = await res.json();
        return Array.isArray(data?.[targetKeyId]) ? data[targetKeyId] : null;
    } catch {
        return null;
    }
}

async function rotateVaultEntry(ctx, targetKeyId, entryId) {
    try {
        const res = await originalFetchRef(['/api', 'secrets', 'rotate'].join('/'), {
            method: 'POST',
            headers: buildJsonHeaders(ctx),
            body: JSON.stringify({ key: targetKeyId, id: entryId }),
        });
        return res.ok;
    } catch {
        return false;
    }
}

export async function applySecretKey(targetKeyId, valueToApply) {
    if (!targetKeyId) return;
    const ctx = getContextSafe();
    const fp = getKeyFingerprint(valueToApply);
    const cacheKey = `${targetKeyId}:${fp}`;
    const entries = await readVaultEntries(ctx, targetKeyId);
    let matched = entries.find(entry => entry && (entry.label === fp || entry.id === vaultIdCache.get(cacheKey)));
    if (!matched) {
        const rawEntries = await viewVaultEntries(ctx, targetKeyId);
        matched = rawEntries?.find(entry => entry && entry.value === valueToApply);
    }

    if (matched?.id) {
        vaultIdCache.set(cacheKey, matched.id);
        if (!matched.active && !await rotateVaultEntry(ctx, targetKeyId, matched.id)) throw new Error('SillyTavern 拒绝切换密钥');
    } else {
        const writeRes = await originalFetchRef('/api/secrets/write', {
            method: 'POST',
            headers: buildJsonHeaders(ctx),
            body: JSON.stringify({ key: targetKeyId, value: valueToApply, label: fp }),
        });
        if (!writeRes.ok) throw new Error(`写入 SillyTavern 密钥失败 (HTTP ${writeRes.status})`);
        const updatedEntries = await readVaultEntries(ctx, targetKeyId);
        const created = updatedEntries?.find(entry => entry?.active && entry.label === fp);
        if (!created?.id) throw new Error('SillyTavern 未返回新启用的密钥条目');
        vaultIdCache.set(cacheKey, created.id);
    }

    const inputEl = document.getElementById(targetKeyId);
    if (inputEl && 'value' in inputEl) {
        inputEl.value = valueToApply;
    }
    return vaultIdCache.get(cacheKey);
}

function readLocalSharedUsage(nowMs = Date.now()) {
    try {
        const raw = globalThis.localStorage?.getItem(SHARED_USAGE_STORAGE_KEY);
        if (raw) {
            return syncUsageCycle(JSON.parse(raw), nowMs);
        }
    } catch {
        // ignore storage errors
    }
    return { cycleKey: getQuotaCycleKey(nowMs), counts: {} };
}

function writeLocalSharedUsage(store) {
    try {
        globalThis.localStorage?.setItem(SHARED_USAGE_STORAGE_KEY, JSON.stringify(store));
    } catch {
        // ignore storage errors
    }
}

export function getStorageMode() {
    if (pluginAvailable === true) return 'server';
    if (pluginAvailable === false) return 'local';
    return 'checking';
}

export async function reloadSharedUsage(nowMs = Date.now()) {
    const root = getRootSettings();
    const ctx = getContextSafe();

    if (pluginAvailable !== false) {
        try {
            const res = await originalFetchRef(`${PLUGIN_BASE}/usage`, {
                method: 'GET',
                headers: buildJsonHeaders(ctx),
                cache: 'no-store',
            });
            if (res.ok) {
                pluginAvailable = true;
                const serverStore = syncUsageCycle(await res.json(), nowMs);
                root.usage = serverStore;
                writeLocalSharedUsage(serverStore);
                return serverStore;
            }
            if (res.status === 404) {
                pluginAvailable = false;
            }
        } catch {
            // network/plugin unavailable, fall back to localStorage
        }
    }

    const localStore = readLocalSharedUsage(nowMs);
    const localSynced = syncUsageCycle(localStore, nowMs);
    const rootSynced = syncUsageCycle(root.usage, nowMs);

    // Merge counts taking the max per (key, model) within the same cycle
    const mergedCounts = { ...rootSynced.counts };
    for (const [k, modelsMap] of Object.entries(localSynced.counts || {})) {
        if (!mergedCounts[k]) mergedCounts[k] = {};
        for (const [m, cnt] of Object.entries(modelsMap || {})) {
            mergedCounts[k][m] = Math.max(mergedCounts[k][m] || 0, Number(cnt) || 0);
        }
    }
    const merged = { cycleKey: localSynced.cycleKey, counts: mergedCounts };
    root.usage = merged;
    writeLocalSharedUsage(merged);
    return merged;
}

export async function commitSharedUsageIncrement(apiKey, modelKey, nowMs = Date.now()) {
    const root = getRootSettings();
    const ctx = getContextSafe();

    if (pluginAvailable !== false) {
        try {
            const res = await originalFetchRef(`${PLUGIN_BASE}/usage/increment`, {
                method: 'POST',
                headers: buildJsonHeaders(ctx),
                body: JSON.stringify({ apiKey, modelKey, nowMs }),
            });
            if (res.ok) {
                pluginAvailable = true;
                const updated = syncUsageCycle(await res.json(), nowMs);
                root.usage = updated;
                writeLocalSharedUsage(updated);
                return updated;
            }
            if (res.status === 404) {
                pluginAvailable = false;
            }
        } catch {
            // fallback below
        }
    }

    const latest = await reloadSharedUsage(nowMs);
    recordSuccessUsage(latest, apiKey, modelKey, nowMs, null);
    root.usage = latest;
    writeLocalSharedUsage(latest);
    return latest;
}

export async function resetSharedUsage() {
    const root = getRootSettings();
    const ctx = getContextSafe();

    if (pluginAvailable !== false) {
        try {
            const res = await originalFetchRef(`${PLUGIN_BASE}/usage/reset`, {
                method: 'POST',
                headers: buildJsonHeaders(ctx),
            });
            if (res.ok) {
                pluginAvailable = true;
                const resetStore = syncUsageCycle(await res.json());
                root.usage = resetStore;
                writeLocalSharedUsage(resetStore);
                return resetStore;
            }
            if (res.status === 404) {
                pluginAvailable = false;
            }
        } catch {
            // fallback below
        }
    }

    const empty = { cycleKey: getQuotaCycleKey(), counts: {} };
    root.usage = empty;
    writeLocalSharedUsage(empty);
    return empty;
}

export async function syncCurrentProfileActiveKey() {
    const root = getRootSettings();
    await reloadSharedUsage();
    const { id: profileId } = getCurrentProfileInfo();
    const profile = ensureProfileSettings(root, profileId);
    const { model, secretKey: providerKeyId } = getActiveSourceAndModel();

    if (!profile.enabled || !providerKeyId || profile.keys.length === 0) {
        return;
    }

    const selection = selectNextKey({
        keys: profile.keys,
        currentIndex: profile.currentKeyIndex,
        strategy: 'on-error-or-quota',
        usageStore: root.usage,
        config: profile.parsedQuotaConfig,
        model,
    });

    if (selection) {
        profile.currentKeyIndex = selection.index;
        await applySecretKey(providerKeyId, selection.key);
        saveSettings();
    }
}

function isGenerationRequest(input, init) {
    const raw = typeof input === 'string' || input instanceof URL ? input : input?.url;
    if (!raw || !URL.canParse(raw, location.href)) return false;
    const url = new URL(raw, location.href);
    const method = String(init?.method ?? 'GET').toUpperCase();
    return url.origin === location.origin && method === 'POST' && GENERATION_PATHS.has(url.pathname);
}

function installFetchInterceptor() {
    if (fetchPatched) return;
    fetchPatched = true;
    originalFetchRef = globalThis.fetch.bind(globalThis);

    async function fetchWithRotation(input, init, transport = originalFetchRef) {
        if (init?.signal?.[LOCAL_REPLAY] || init?.[ROTATION_SCOPE] || !isGenerationRequest(input, init)) {
            return transport(input, init);
        }

        // The scope lives only in RequestInit and is shared by every attempt.
        const requestInit = { ...init, [ROTATION_SCOPE]: {} };
        let parsedBody = null;
        if (typeof init?.body === 'string') {
            try {
                parsedBody = JSON.parse(init.body);
            } catch {
                // ignore non-JSON body
            }
        }

        const { model, secretKey: providerKeyId } = getActiveSourceAndModel(parsedBody);
        const { id: profileId } = getCurrentProfileInfo();
        const root = getRootSettings();
        const profile = ensureProfileSettings(root, profileId);
        const refreshUI = () => {
            renderPanel({
                getRootSettings,
                getCurrentProfileInfo,
                getActiveSourceAndModel,
                applySecretKey,
                syncCurrentProfileActiveKey,
                resetSharedUsage,
                getStorageMode,
                saveSettings,
            });
        };

        const isGemini = providerKeyId === SOURCE_TO_SECRET_KEY.google
            && Boolean(parsedBody?.chat_completion_source);
        const { bucket, rpm, tpm } = getGeminiMinuteLimits(profile.parsedQuotaConfig, model);
        const hasMinuteLimits = isGemini && profile.enabled && profile.keys.length > 0 && (rpm > 0 || tpm > 0);

        const prepareGeminiRequest = (options, _key, vaultId) => {
            if (!vaultId) throw new Error('SillyTavern 未返回所选 Gemini 密钥的 ID。');
            const limits = [rpm, tpm, ...getQuotaCountErrorCodes(profile)].join(',');
            const quotaHeader = `${limits};${encodeURIComponent(bucket)}`;
            const headers = buildGeminiRequestHeaders(options.headers, buildJsonHeaders(getContextSafe()), quotaHeader);
            return { ...options, headers, body: JSON.stringify({ ...parsedBody, secret_id: vaultId }) };
        };

        const rotate = async () => {
            if (hasMinuteLimits) {
                if (parsedBody.reverse_proxy) throw new Error('Gemini 分钟限额需要直连 Gemini Developer API。');
                const capability = await originalFetchRef('/api/backends/chat-completions/st-key-rotator-quota', {
                    cache: 'no-store',
                    signal: init?.signal,
                });
                if (capability.status !== 204) {
                    throw new Error(`SillyTavern Gemini 限流接入未就绪 (HTTP ${capability.status})。`);
                }
            }

            return executeWithKeyRotation({
                originalFetch: transport,
                input,
                init: requestInit,
                getProfileContext: () => ({
                    enabled: profile.enabled,
                    profile,
                    usageStore: root.usage,
                    secretKey: providerKeyId,
                    model,
                    save: saveSettings,
                }),
                applySecretKey,
                prepareRequest: hasMinuteLimits ? prepareGeminiRequest : undefined,
                reloadUsageStore: () => reloadSharedUsage(),
                commitUsageIncrement: (apiKey, modelKey, ts) => commitSharedUsageIncrement(apiKey, modelKey, ts),
                onAllQuotaExhausted: (model) => {
                    globalThis.toastr?.warning?.(
                        `当前 Profile 下所有 API Key 对模型 "${model || 'default'}" 的今日 Quota 已用尽 (16:00 GMT+8 重置)。`,
                        'ST Key Rotator',
                    );
                },
                onRetryNotification: ({ type, statusCode, quotaKinds, attempt, maxRetries, keyRetryIndex, keyMax }) => {
                    const prefix = formatStatusPrefix(statusCode, quotaKinds);
                    if (type === 'rotate') {
                        showReplacingToast('warning', `${prefix}，正以另一个 API KEY重试(${keyRetryIndex}/${keyMax})`);
                    } else {
                        showReplacingToast('info', `${prefix}，正在重试(${attempt}/${maxRetries})`);
                    }
                },
                onInputExceedsTpm: () => {
                    showReplacingToast('error', '本地拦截，单次输入超过模型 TPM 上限，已停止生成', 'localQuota');
                },
                onAllGeminiQuotasExhausted: ({ hasDailyQuota }) => {
                    const message = hasDailyQuota
                        ? '所有 API Key 的 Quota 已用尽，其中包含每日额度限制'
                        : '所有 API Key 的 60秒 Quota 已用尽，请 1 分钟后重试';
                    showReplacingToast('warning', message);
                },
                onGeminiQuotaExhausted: (kinds, response) => {
                    const retryAfter = response.headers.get('Retry-After');
                    const wait = !kinds.includes('RPD') && /^\d+$/.test(retryAfter)
                        ? `，请等待 ${retryAfter} 秒后重试`
                        : '';
                    showReplacingToast('warning', `${formatStatusPrefix(429, kinds)}${wait}`);
                },
                onStatusUpdate: refreshUI,
            });
        };
        if (providerKeyId && profile.enabled && profile.keys.length && navigator.locks) {
            return navigator.locks.request(`st-key-rotator:${providerKeyId}`, { signal: init?.signal }, rotate);
        }
        return rotate();
    }

    fetchWithRotation[ROTATION_FETCH] = fetchWithRotation;
    globalThis.fetch = fetchWithRotation;
}

function bindEvents() {
    const ctx = getContextSafe();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes || {};
    if (!eventSource) return;

    const onProfileOrSettingsChanged = async () => {
        await syncCurrentProfileActiveKey();
        renderPanel({
            getRootSettings,
            getCurrentProfileInfo,
            getActiveSourceAndModel,
            applySecretKey,
            syncCurrentProfileActiveKey,
            resetSharedUsage,
            getStorageMode,
            saveSettings,
        });
    };

    const eventsToWatch = [
        eventTypes.APP_READY,
        eventTypes.CONNECTION_PROFILE_LOADED,
        eventTypes.CONNECTION_PROFILE_CREATED,
        eventTypes.CONNECTION_PROFILE_UPDATED,
        eventTypes.CONNECTION_PROFILE_DELETED,
        eventTypes.CHAT_COMPLETION_SETTINGS_READY,
        eventTypes.CHATCOMPLETION_SOURCE_CHANGED,
        eventTypes.CHATCOMPLETION_MODEL_CHANGED,
    ].filter(Boolean);

    for (const evt of eventsToWatch) {
        eventSource.on(evt, onProfileOrSettingsChanged);
    }
}

jQuery(async () => {
    const deps = {
        getRootSettings,
        getCurrentProfileInfo,
        getActiveSourceAndModel,
        applySecretKey,
        syncCurrentProfileActiveKey,
        resetSharedUsage,
        getStorageMode,
        saveSettings,
    };
    installFetchInterceptor();
    mountExtensionUI(deps);
    bindEvents();
    await syncCurrentProfileActiveKey();
    renderPanel(deps);
    console.log('[STKeyRotator] Initialized.');
});
