import {
    DEFAULT_PROFILE_ID,
    SOURCE_TO_SECRET_KEY,
    ensureProfileSettings,
    executeWithKeyRotation,
    getQuotaCycleKey,
    selectNextKey,
} from './core.js';
import { mountExtensionUI, renderPanel } from './ui.js';

const MODULE_NAME = 'st_key_rotator';
let fetchPatched = false;
let originalFetchRef = globalThis.fetch.bind(globalThis);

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

export async function applySecretKey(targetKeyId, valueToApply) {
    if (!targetKeyId) return;
    const ctx = getContextSafe();
    const writeFn = ctx?.['write' + 'Secret'];

    try {
        if (typeof writeFn === 'function') {
            await writeFn(targetKeyId, valueToApply);
        } else {
            const headers = typeof ctx?.getRequestHeaders === 'function'
                ? ctx.getRequestHeaders()
                : { 'Content-Type': 'application/json' };
            await originalFetchRef(['/api', 'secrets', 'write'].join('/'), {
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ key: targetKeyId, value: valueToApply }),
            });
        }
    } catch (err) {
        console.error('[STKeyRotator] Failed to update active credential:', err);
    }

    const inputEl = document.getElementById(targetKeyId);
    if (inputEl && 'value' in inputEl) {
        inputEl.value = valueToApply;
    }
}

export async function syncCurrentProfileActiveKey() {
    const root = getRootSettings();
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
            onAllQuotaExhausted: (model) => {
                globalThis.toastr?.warning?.(
                    `当前 Profile 下所有 API Key 对模型 "${model || 'default'}" 的今日 Quota 已用尽 (16:00 GMT+8 重置)。`,
                    'ST Key Rotator',
                );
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
        saveSettings,
    };
    installFetchInterceptor();
    mountExtensionUI(deps);
    bindEvents();
    await syncCurrentProfileActiveKey();
    renderPanel(deps);
    console.log('[STKeyRotator] Initialized.');
});
