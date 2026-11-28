import {
    DEFAULT_PROFILE_ID,
    SOURCE_TO_SECRET_KEY,
    ensureProfileSettings,
    executeWithKeyRotation,
    getKeyFingerprint,
    getQuotaCycleKey,
    recordSuccessUsage,
    selectNextKey,
    syncUsageCycle,
} from './core.js';
import { mountExtensionUI, renderPanel } from './ui.js';

const MODULE_NAME = 'st_key_rotator';
const SHARED_USAGE_STORAGE_KEY = 'st_key_rotator_shared_usage_v1';
const PLUGIN_BASE = '/api/plugins/st-key-rotator';
let pluginAvailable = null; // null = unknown, true/false cached after check (re-checked on errors)
let fetchPatched = false;
let originalFetchRef = globalThis.fetch.bind(globalThis);
let activeRetryToast = null;

function formatStatusPrefix(statusCode) {
    if (statusCode === 503) return 'API 服务负载高';
    if (statusCode === 429) return '模型/密钥用量已达上限';
    return `API KEY 错误(${statusCode})`;
}

function showReplacingToast(level, message) {
    const t = globalThis.toastr;
    if (!t) return;
    if (activeRetryToast) {
        try {
            t.clear?.(activeRetryToast, { force: true });
        } catch {
            activeRetryToast?.remove?.();
        }
        activeRetryToast = null;
    }
    const fn = t[level];
    if (typeof fn === 'function') {
        activeRetryToast = fn.call(t, message, 'ST Key Rotator') || null;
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

const activeKeyCache = new Map();
const vaultIdCache = new Map();

function buildJsonHeaders(ctx) {
    const base = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    return {
        ...base,
        'Content-Type': 'application/json',
    };
}

async function readVaultEntries(ctx, targetKeyId) {
    try {
        const res = await originalFetchRef(['/api', 'secrets', 'read'].join('/'), {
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
    if (activeKeyCache.get(targetKeyId) === valueToApply) {
        return;
    }

    const ctx = getContextSafe();
    const fp = getKeyFingerprint(valueToApply);
    const cacheKey = `${targetKeyId}:${fp}`;
    let appliedViaRotate = false;

    try {
        const entries = await readVaultEntries(ctx, targetKeyId);
        if (entries) {
            let matched = entries.find(
                e => e && (e.label === fp || e.id === vaultIdCache.get(cacheKey)),
            );

            if (!matched) {
                const rawEntries = await viewVaultEntries(ctx, targetKeyId);
                if (rawEntries) {
                    matched = rawEntries.find(e => e && e.value === valueToApply);
                }
            }

            if (matched && matched.id) {
                vaultIdCache.set(cacheKey, matched.id);
                if (matched.active) {
                    appliedViaRotate = true;
                } else {
                    appliedViaRotate = await rotateVaultEntry(ctx, targetKeyId, matched.id);
                }
            }
        }

        if (!appliedViaRotate) {
            const headers = buildJsonHeaders(ctx);
            const writeRes = await originalFetchRef(['/api', 'secrets', 'write'].join('/'), {
                method: 'POST',
                headers,
                body: JSON.stringify({ key: targetKeyId, value: valueToApply, label: fp }),
            });
            if (writeRes.ok) {
                const updatedEntries = await readVaultEntries(ctx, targetKeyId);
                const created = updatedEntries?.find(e => e && (e.label === fp || e.active));
                if (created?.id) {
                    vaultIdCache.set(cacheKey, created.id);
                }
            } else {
                const writeFn = ctx?.['write' + 'Secret'];
                if (typeof writeFn === 'function') {
                    await writeFn(targetKeyId, valueToApply);
                }
            }
        }

        activeKeyCache.set(targetKeyId, valueToApply);
    } catch (err) {
        console.error('[STKeyRotator] Failed to update active credential:', err);
    }

    const inputEl = document.getElementById(targetKeyId);
    if (inputEl && 'value' in inputEl) {
        inputEl.value = valueToApply;
    }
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

function isGenerationRequest(url, init) {
    if (!url || typeof url !== 'string') return false;
    const method = (init?.method || 'GET').toUpperCase();
    if (method !== 'POST') return false;
    return (
        url.includes('/api/backends/chat-completions/generate') ||
        url.includes('/api/backends/text-completions/generate')
    );
}

function installFetchInterceptor() {
    if (fetchPatched) return;
    fetchPatched = true;
    originalFetchRef = globalThis.fetch.bind(globalThis);

    globalThis.fetch = async function stKeyRotatorFetch(input, init) {
        const url = typeof input === 'string' ? input : input?.url || '';
        if (!isGenerationRequest(url, init)) {
            return originalFetchRef(input, init);
        }

        let parsedBody = null;
        if (typeof init?.body === 'string') {
            try {
                parsedBody = JSON.parse(init.body);
            } catch {
                // ignore non-JSON body
            }
        }

        const refreshUI = () => {
            renderPanel({
                getRootSettings,
                getCurrentProfileInfo,
                getActiveSourceAndModel,
                applySecretKey,
                syncCurrentProfileActiveKey,
                resetSharedUsage,
                saveSettings,
            });
        };

        return executeWithKeyRotation({
            originalFetch: originalFetchRef,
            input,
            init,
            getProfileContext: () => {
                const root = getRootSettings();
                const { id: profileId } = getCurrentProfileInfo();
                const profile = ensureProfileSettings(root, profileId);
                const { model, secretKey: providerKeyId } = getActiveSourceAndModel(parsedBody);
                return {
                    enabled: profile.enabled,
                    profile,
                    usageStore: root.usage,
                    secretKey: providerKeyId,
                    model,
                    save: saveSettings,
                };
            },
            applySecretKey,
            reloadUsageStore: () => reloadSharedUsage(),
            commitUsageIncrement: (apiKey, modelKey, ts) => commitSharedUsageIncrement(apiKey, modelKey, ts),
            onAllQuotaExhausted: (model) => {
                globalThis.toastr?.warning?.(
                    `当前 Profile 下所有 API Key 对模型 "${model || 'default'}" 的今日 Quota 已用尽 (16:00 GMT+8 重置)。`,
                    'ST Key Rotator',
                );
            },
            onRetryNotification: ({ type, statusCode, attempt, maxRetries, keyRetryIndex, keyMax }) => {
                const prefix = formatStatusPrefix(statusCode);
                if (type === 'rotate') {
                    showReplacingToast('warning', `${prefix}，正以另一个 API KEY重试(${keyRetryIndex}/${keyMax})`);
                } else {
                    showReplacingToast('info', `${prefix}，正在重试(${attempt}/${maxRetries})`);
                }
            },
            onStatusUpdate: refreshUI,
        });
    };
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
        saveSettings,
    };
    installFetchInterceptor();
    mountExtensionUI(deps);
    bindEvents();
    await syncCurrentProfileActiveKey();
    renderPanel(deps);
    console.log('[STKeyRotator] Initialized.');
});
