import {
    ensureProfileSettings,
    getEffectiveQuota,
    getNextResetTimestamp,
    getQuotaCycleKey,
    getUsageCount,
    isQuotaReached,
    maskApiKey,
    parseQuotaConfig,
    parseStatusCodesInput,
    resolveUsageModelKey,
    summarizeConfiguredModelsQuota,
    syncUsageCycle,
} from './core.js';
import { getGeminiMinuteLimits } from './gemini-quota.js';

const PANEL_ID = 'st-key-rotator-drawer';
const revealedKeys = new Set();
let quotaSummaryOpen = false;

function formatResetTime(ts) {
    const d = new Date(ts);
    const utc8 = new Date(d.getTime() + 8 * 3600 * 1000);
    const yyyy = utc8.getUTCFullYear();
    const mm = String(utc8.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(utc8.getUTCDate()).padStart(2, '0');
    const hh = String(utc8.getUTCHours()).padStart(2, '0');
    const mi = String(utc8.getUTCMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi} GMT+8`;
}

export function renderPanel(deps) {
    const container = document.getElementById(PANEL_ID);
    if (!container) return;

    const {
        getRootSettings,
        getCurrentProfileInfo,
        getActiveSourceAndModel,
        applySecretKey,
        syncCurrentProfileActiveKey,
        resetSharedUsage,
        getStorageMode,
        saveSettings,
    } = deps;

    const root = getRootSettings();
    syncUsageCycle(root.usage);
    const { id: profileId, name: profileName } = getCurrentProfileInfo();
    const profile = ensureProfileSettings(root, profileId);
    const { source, model } = getActiveSourceAndModel();
    const config = profile.parsedQuotaConfig || { default_quota: 0, models: {}, keys: {} };
    const nextReset = formatResetTime(getNextResetTimestamp());

    const contentEl = container.querySelector('.inline-drawer-content');
    if (!contentEl) return;

    contentEl.innerHTML = '';

    const panel = document.createElement('div');
    panel.className = 'st-kr-panel';

    // 1. Profile & Master Toggle
    const headerSec = document.createElement('div');
    headerSec.className = 'st-kr-section';

    const topRow = document.createElement('div');
    topRow.className = 'st-kr-row-between';

    const profileBadge = document.createElement('div');
    profileBadge.className = 'st-kr-profile-badge';
    profileBadge.textContent = `Profile: ${profileName}`;
    topRow.appendChild(profileBadge);

    const enableLabel = document.createElement('label');
    enableLabel.className = 'checkbox_label';
    const enableCb = document.createElement('input');
    enableCb.type = 'checkbox';
    enableCb.checked = profile.enabled;
    enableCb.addEventListener('change', async () => {
        profile.enabled = enableCb.checked;
        saveSettings();
        if (profile.enabled) {
            await syncCurrentProfileActiveKey();
        }
        renderPanel(deps);
    });
    const enableSpan = document.createElement('span');
    enableSpan.textContent = '启用自动 Rotate';
    enableLabel.appendChild(enableCb);
    enableLabel.appendChild(enableSpan);
    topRow.appendChild(enableLabel);
    headerSec.appendChild(topRow);

    const mergedGroup = model ? resolveUsageModelKey(config, model) : '';
    const mergeLabel = mergedGroup && mergedGroup !== model ? ` (合并组: ${mergedGroup})` : '';
    const metaRow = document.createElement('div');
    metaRow.className = 'st-kr-row-between st-kr-hint';
    metaRow.textContent = `当前源: ${source || '未知'} | 模型: ${model || '未选择'}${mergeLabel} | 周期: ${root.usage.cycleKey} (下次重置: ${nextReset})`;
    headerSec.appendChild(metaRow);

    const strategyRow = document.createElement('div');
    strategyRow.className = 'st-kr-row-between';

    const stratLeft = document.createElement('div');
    stratLeft.className = 'st-kr-row';
    const stratLabel = document.createElement('span');
    stratLabel.textContent = '轮转策略:';
    const stratSelect = document.createElement('select');
    stratSelect.className = 'text_pole';
    stratSelect.style.width = 'auto';
    stratSelect.innerHTML = `
        <option value="round-robin">每次请求轮转 (Round-Robin)</option>
        <option value="on-error-or-quota">仅在报错/达Quota时轮转</option>
    `;
    stratSelect.value = profile.rotationMode;
    stratSelect.addEventListener('change', () => {
        profile.rotationMode = stratSelect.value;
        saveSettings();
    });
    stratLeft.appendChild(stratLabel);
    stratLeft.appendChild(stratSelect);
    strategyRow.appendChild(stratLeft);

    const storageMode = typeof getStorageMode === 'function' ? getStorageMode() : 'checking';
    const storageBadge = document.createElement('span');
    if (storageMode === 'server') {
        storageBadge.className = 'st-kr-badge server';
        storageBadge.textContent = '存储: 服务端插件 (跨设备/全用户)';
        storageBadge.title = '已连接 /api/plugins/st-key-rotator，所有用户和设备共享实时用量';
    } else if (storageMode === 'local') {
        storageBadge.className = 'st-kr-badge local';
        storageBadge.textContent = '存储: 本地 Fallback (同浏览器)';
        storageBadge.title = '未检测到服务端插件，当前通过浏览器 localStorage 在同浏览器内跨用户共享';
    } else {
        storageBadge.className = 'st-kr-badge';
        storageBadge.textContent = '存储: 检测中...';
    }
    strategyRow.appendChild(storageBadge);

    headerSec.appendChild(strategyRow);

    panel.appendChild(headerSec);

    // 2. API Key List Section
    const keysSec = document.createElement('div');
    keysSec.className = 'st-kr-section';

    const keysTitle = document.createElement('div');
    keysTitle.className = 'st-kr-section-title';
    keysTitle.textContent = `API Key 列表 (${profile.keys.length})`;
    keysSec.appendChild(keysTitle);

    const addRow = document.createElement('div');
    addRow.className = 'st-kr-row';
    const keyInput = document.createElement('input');
    keyInput.type = 'text';
    keyInput.className = 'text_pole';
    keyInput.style.flex = '1';
    keyInput.placeholder = '输入 API Key（支持逗号/分号/换行批量添加）';

    const addBtn = document.createElement('div');
    addBtn.className = 'menu_button menu_button_icon';
    addBtn.textContent = '添加';

    const handleAddKeys = async () => {
        const raw = keyInput.value.trim();
        if (!raw) return;
        const incoming = raw.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
        let added = 0;
        for (const k of incoming) {
            if (!profile.keys.includes(k)) {
                profile.keys.push(k);
                added++;
            }
        }
        keyInput.value = '';
        if (added > 0) {
            saveSettings();
            await syncCurrentProfileActiveKey();
            renderPanel(deps);
            globalThis.toastr?.success?.(`已添加 ${added} 个 API Key`, 'ST Key Rotator');
        } else {
            globalThis.toastr?.info?.('没有新的 Key 被添加（可能已存在）', 'ST Key Rotator');
        }
    };

    addBtn.addEventListener('click', handleAddKeys);
    keyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleAddKeys();
        }
    });

    addRow.appendChild(keyInput);
    addRow.appendChild(addBtn);
    keysSec.appendChild(addRow);

    if (source === 'makersuite' || source === 'google') {
        const { rpm, tpm } = getGeminiMinuteLimits(config, model);
        if (rpm || tpm) {
            const limits = [rpm ? `${rpm} RPM` : '', tpm ? `${tpm} TPM` : ''].filter(Boolean).join(' · ');
            const minuteHint = document.createElement('div');
            minuteHint.className = 'st-kr-hint';
            minuteHint.textContent = `每把 Key 的 60 秒上限（${model || '当前模型'}） ${limits}`;
            keysSec.appendChild(minuteHint);
        }
    }

    const listEl = document.createElement('div');
    listEl.className = 'st-kr-key-list';

    if (profile.keys.length === 0) {
        const emptyHint = document.createElement('div');
        emptyHint.className = 'st-kr-hint';
        emptyHint.textContent = '当前 Profile 暂无 API Key，请在上方添加。';
        listEl.appendChild(emptyHint);
    } else {
        profile.keys.forEach((apiKey, idx) => {
            const isActive = idx === profile.currentKeyIndex;
            const used = getUsageCount(root.usage, apiKey, model, undefined, config);
            const quota = getEffectiveQuota(config, apiKey, model);
            const exhausted = isQuotaReached(root.usage, config, apiKey, model);

            const item = document.createElement('div');
            item.className = 'st-kr-key-item';
            if (isActive) item.classList.add('is-active');
            if (exhausted) item.classList.add('is-exhausted');

            const main = document.createElement('div');
            main.className = 'st-kr-key-main';

            const idxSpan = document.createElement('span');
            idxSpan.className = `st-kr-badge ${isActive ? 'active' : ''}`;
            idxSpan.textContent = isActive ? `#${idx + 1} 当前` : `#${idx + 1}`;
            main.appendChild(idxSpan);

            const keyText = document.createElement('span');
            keyText.className = 'st-kr-key-text';
            keyText.textContent = revealedKeys.has(apiKey) ? apiKey : maskApiKey(apiKey);
            main.appendChild(keyText);

            const quotaBadge = document.createElement('span');
            quotaBadge.className = `st-kr-badge ${exhausted ? 'exhausted' : ''}`;
            quotaBadge.textContent = quota > 0 ? `${used} / ${quota}` : `${used} / ∞`;
            quotaBadge.title = model ? `模型 ${model} 今日 HTTP 2xx 计数` : '今日 HTTP 2xx 计数';
            main.appendChild(quotaBadge);

            item.appendChild(main);

            const actions = document.createElement('div');
            actions.className = 'st-kr-key-actions';

            const eyeBtn = document.createElement('div');
            eyeBtn.className = 'menu_button menu_button_icon';
            eyeBtn.textContent = revealedKeys.has(apiKey) ? '隐藏' : '显示';
            eyeBtn.addEventListener('click', () => {
                if (revealedKeys.has(apiKey)) revealedKeys.delete(apiKey);
                else revealedKeys.add(apiKey);
                renderPanel(deps);
            });
            actions.appendChild(eyeBtn);

            if (!isActive) {
                const useBtn = document.createElement('div');
                useBtn.className = 'menu_button menu_button_icon';
                useBtn.textContent = '选用';
                useBtn.addEventListener('click', async () => {
                    profile.currentKeyIndex = idx;
                    saveSettings();
                    const { secretKey } = getActiveSourceAndModel();
                    await applySecretKey(secretKey, apiKey);
                    renderPanel(deps);
                });
                actions.appendChild(useBtn);
            }

            const delBtn = document.createElement('div');
            delBtn.className = 'menu_button menu_button_icon';
            delBtn.textContent = '删除';
            delBtn.addEventListener('click', async () => {
                profile.keys.splice(idx, 1);
                if (profile.keys.length === 0) {
                    profile.currentKeyIndex = 0;
                } else if (profile.currentKeyIndex >= profile.keys.length) {
                    profile.currentKeyIndex = 0;
                }
                saveSettings();
                await syncCurrentProfileActiveKey();
                renderPanel(deps);
            });
            actions.appendChild(delBtn);

            item.appendChild(actions);
            listEl.appendChild(item);
        });
    }

    keysSec.appendChild(listEl);
    panel.appendChild(keysSec);

    // 3. HTTP Retry Settings Section
    const retrySec = document.createElement('div');
    retrySec.className = 'st-kr-section';

    const retryTitle = document.createElement('div');
    retryTitle.className = 'st-kr-section-title';
    retryTitle.textContent = 'HTTP 状态码重试与轮转策略';
    retrySec.appendChild(retryTitle);

    const codesRow = document.createElement('div');
    codesRow.className = 'st-kr-row';
    const codesLabel = document.createElement('span');
    codesLabel.textContent = '轮转 Key 并重试 (4xx):';
    const codesInput = document.createElement('input');
    codesInput.type = 'text';
    codesInput.className = 'text_pole';
    codesInput.style.flex = '1';
    codesInput.value = profile.rotateStatusCodes.join(', ');
    codesInput.placeholder = '例如: 429, 401, 403';
    codesInput.addEventListener('change', () => {
        profile.rotateStatusCodes = parseStatusCodesInput(codesInput.value);
        codesInput.value = profile.rotateStatusCodes.join(', ');
        saveSettings();
    });
    codesRow.appendChild(codesLabel);
    codesRow.appendChild(codesInput);
    retrySec.appendChild(codesRow);

    const sameKeyRow = document.createElement('div');
    sameKeyRow.className = 'st-kr-row';
    const sameKeyLabel = document.createElement('span');
    sameKeyLabel.textContent = '仅原 Key 重试不轮转 (5xx):';
    const sameKeyInput = document.createElement('input');
    sameKeyInput.type = 'text';
    sameKeyInput.className = 'text_pole';
    sameKeyInput.style.flex = '1';
    sameKeyInput.value = profile.sameKeyRetryStatusCodes.join(', ');
    sameKeyInput.placeholder = '例如: 500, 502, 503, 504（留空则 5xx 不重试）';
    sameKeyInput.addEventListener('change', () => {
        profile.sameKeyRetryStatusCodes = parseStatusCodesInput(sameKeyInput.value);
        sameKeyInput.value = profile.sameKeyRetryStatusCodes.join(', ');
        saveSettings();
    });
    sameKeyRow.appendChild(sameKeyLabel);
    sameKeyRow.appendChild(sameKeyInput);
    retrySec.appendChild(sameKeyRow);

    const countErrRow = document.createElement('div');
    countErrRow.className = 'st-kr-row';
    const countErrLabel = document.createElement('span');
    countErrLabel.textContent = '计入限额的错误码:';
    const countErrInput = document.createElement('input');
    countErrInput.type = 'text';
    countErrInput.className = 'text_pole';
    countErrInput.style.flex = '1';
    countErrInput.value = (profile.countErrorStatusCodes || []).join(', ');
    countErrInput.placeholder = '例如: 400, 422（留空则仅 2xx 计入限额）';
    countErrInput.addEventListener('change', () => {
        profile.countErrorStatusCodes = parseStatusCodesInput(countErrInput.value);
        countErrInput.value = profile.countErrorStatusCodes.join(', ');
        saveSettings();
    });
    countErrRow.appendChild(countErrLabel);
    countErrRow.appendChild(countErrInput);
    retrySec.appendChild(countErrRow);

    const retryParamsRow = document.createElement('div');
    retryParamsRow.className = 'st-kr-row';

    const maxLabel = document.createElement('span');
    maxLabel.textContent = '最大重试次数:';
    const maxInput = document.createElement('input');
    maxInput.type = 'number';
    maxInput.min = '0';
    maxInput.max = '20';
    maxInput.className = 'text_pole';
    maxInput.style.width = '72px';
    maxInput.value = String(profile.maxRetries);
    maxInput.addEventListener('change', () => {
        profile.maxRetries = Math.max(0, parseInt(maxInput.value, 10) || 0);
        saveSettings();
    });

    const delayLabel = document.createElement('span');
    delayLabel.textContent = '重试间隔 (ms):';
    const delayInput = document.createElement('input');
    delayInput.type = 'number';
    delayInput.min = '0';
    delayInput.step = '100';
    delayInput.className = 'text_pole';
    delayInput.style.width = '88px';
    delayInput.value = String(profile.retryDelayMs);
    delayInput.addEventListener('change', () => {
        profile.retryDelayMs = Math.max(0, parseInt(delayInput.value, 10) || 0);
        saveSettings();
    });

    retryParamsRow.appendChild(maxLabel);
    retryParamsRow.appendChild(maxInput);
    retryParamsRow.appendChild(delayLabel);
    retryParamsRow.appendChild(delayInput);
    retrySec.appendChild(retryParamsRow);

    panel.appendChild(retrySec);

    // 4. JSON / YAML Quota Config Section
    const quotaSec = document.createElement('div');
    quotaSec.className = 'st-kr-section';

    const quotaHeader = document.createElement('div');
    quotaHeader.className = 'st-kr-row-between';
    const quotaTitle = document.createElement('div');
    quotaTitle.className = 'st-kr-section-title';
    quotaTitle.textContent = 'Quota 配置 (JSON 或 YAML)';
    quotaHeader.appendChild(quotaTitle);
    quotaSec.appendChild(quotaHeader);

    const quotaTextarea = document.createElement('textarea');
    quotaTextarea.className = 'text_pole st-kr-textarea';
    quotaTextarea.value = profile.quotaConfigText;
    quotaSec.appendChild(quotaTextarea);

    const quotaStatus = document.createElement('div');
    quotaStatus.className = 'st-kr-hint';

    const quotaBtnRow = document.createElement('div');
    quotaBtnRow.className = 'st-kr-row-between';

    const applyCfgBtn = document.createElement('div');
    applyCfgBtn.className = 'menu_button menu_button_icon';
    applyCfgBtn.textContent = '保存并应用配置';
    applyCfgBtn.addEventListener('click', () => {
        const res = parseQuotaConfig(quotaTextarea.value);
        if (!res.ok) {
            quotaStatus.className = 'st-kr-status-err';
            quotaStatus.textContent = `配置解析失败: ${res.error}`;
            return;
        }
        profile.quotaConfigText = quotaTextarea.value;
        profile.parsedQuotaConfig = res.config;
        saveSettings();
        renderPanel(deps);
        globalThis.toastr?.success?.('Quota 配置已保存并生效', 'ST Key Rotator');
    });

    const resetUsageBtn = document.createElement('div');
    resetUsageBtn.className = 'menu_button menu_button_icon';
    resetUsageBtn.textContent = '清空当前计数';
    resetUsageBtn.addEventListener('click', async () => {
        if (typeof resetSharedUsage === 'function') {
            await resetSharedUsage();
        } else {
            root.usage = { cycleKey: getQuotaCycleKey(), counts: {} };
        }
        saveSettings();
        renderPanel(deps);
        globalThis.toastr?.info?.('已清空今日请求计数', 'ST Key Rotator');
    });

    quotaBtnRow.appendChild(applyCfgBtn);
    quotaBtnRow.appendChild(resetUsageBtn);
    quotaSec.appendChild(quotaBtnRow);
    quotaSec.appendChild(quotaStatus);

    // Collapsible aggregated model quota summary across all keys
    const summaryItems = summarizeConfiguredModelsQuota({
        keys: profile.keys,
        usageStore: root.usage,
        config,
    });
    const detailsEl = document.createElement('details');
    detailsEl.className = 'st-kr-details';
    detailsEl.open = quotaSummaryOpen;
    detailsEl.addEventListener('toggle', () => {
        quotaSummaryOpen = detailsEl.open;
    });

    const summaryEl = document.createElement('summary');
    summaryEl.textContent = `已配置模型合并总额度 (${summaryItems.length} 项，汇总 ${profile.keys.length} 个 Key)`;
    detailsEl.appendChild(summaryEl);

    const summaryList = document.createElement('div');
    summaryList.className = 'st-kr-summary-list';

    if (summaryItems.length === 0) {
        const emptySummary = document.createElement('div');
        emptySummary.className = 'st-kr-hint';
        emptySummary.textContent = '暂未在配置中定义 models / merge_models。';
        summaryList.appendChild(emptySummary);
    } else {
        for (const item of summaryItems) {
            const exhausted = !item.hasUnlimited && item.totalQuota > 0 && item.totalUsed >= item.totalQuota;
            const row = document.createElement('div');
            row.className = 'st-kr-summary-item';
            if (exhausted) row.classList.add('is-exhausted');

            const nameSpan = document.createElement('span');
            nameSpan.textContent = item.members.length > 0
                ? `${item.bucket} (${item.members.join(', ')})`
                : item.bucket;
            row.appendChild(nameSpan);

            const countSpan = document.createElement('span');
            countSpan.className = `st-kr-badge ${exhausted ? 'exhausted' : ''}`;
            if (item.hasUnlimited) {
                countSpan.textContent = `${item.totalUsed} / ∞`;
            } else {
                const remain = Math.max(0, item.totalQuota - item.totalUsed);
                countSpan.textContent = `${item.totalUsed} / ${item.totalQuota} (剩 ${remain})`;
            }
            row.appendChild(countSpan);

            summaryList.appendChild(row);
        }
    }

    detailsEl.appendChild(summaryList);
    quotaSec.appendChild(detailsEl);

    panel.appendChild(quotaSec);
    contentEl.appendChild(panel);
}

export function mountExtensionUI(deps) {
    if (document.getElementById(PANEL_ID)) {
        renderPanel(deps);
        return;
    }

    const host =
        document.getElementById('extensions_settings') ||
        document.getElementById('extensions_settings2');

    if (!host) {
        console.warn('[STKeyRotator] Could not find #extensions_settings container.');
        return;
    }

    const drawer = document.createElement('div');
    drawer.id = PANEL_ID;
    drawer.className = 'inline-drawer';
    drawer.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>ST Key Rotator (API Key 轮转与 Quota)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content"></div>
    `;

    host.appendChild(drawer);
    renderPanel(deps);
}
