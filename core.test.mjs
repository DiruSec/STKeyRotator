import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getQuotaCycleKey,
    getNextResetTimestamp,
    parseQuotaConfig,
    getEffectiveQuota,
    getUsageCount,
    recordSuccessUsage,
    isQuotaReached,
    selectNextKey,
    ensureProfileSettings,
    executeWithKeyRotation,
    summarizeConfiguredModelsQuota,
} from './client/core.js';

test('Quota cycle resets daily at 16:00 GMT+8 (08:00 UTC)', () => {
    // 2026-11-29 15:59:59 GMT+8 === 2026-11-29 07:59:59 UTC
    const beforeReset = Date.UTC(2026, 10, 29, 7, 59, 59);
    // 2026-11-29 16:00:00 GMT+8 === 2026-11-29 08:00:00 UTC
    const atReset = Date.UTC(2026, 10, 29, 8, 0, 0);

    assert.equal(getQuotaCycleKey(beforeReset), '2026-11-28');
    assert.equal(getQuotaCycleKey(atReset), '2026-11-29');

    assert.equal(getNextResetTimestamp(beforeReset), atReset);
    assert.equal(getNextResetTimestamp(atReset), Date.UTC(2026, 10, 30, 8, 0, 0));
});

test('parseQuotaConfig supports both YAML and JSON', () => {
    const yamlCfg = `
# comment
default_quota: 10
models:
  gemini-2.5-pro: 50
  gemini-2.5-flash: 500
keys:
  "key-A":
    gemini-2.5-pro: 100
  "key-B":
    default: 25
retry_status_codes: [429, 503]
max_retries: 4
`;
    const resYaml = parseQuotaConfig(yamlCfg);
    assert.equal(resYaml.ok, true);
    assert.equal(resYaml.config.default_quota, 10);
    assert.equal(resYaml.config.models['gemini-2.5-pro'], 50);
    assert.equal(resYaml.config.keys['key-A']['gemini-2.5-pro'], 100);
    assert.equal(resYaml.config.keys['key-B'].default, 25);
    assert.deepEqual(resYaml.config.rotate_status_codes, [429, 503]);
    assert.equal(resYaml.config.max_retries, 4);

    const jsonCfg = JSON.stringify({
        default_quota: 5,
        models: { 'gpt-4o': 40 },
        keys: { 'key-C': { 'gpt-4o': 80 } },
    });
    const resJson = parseQuotaConfig(jsonCfg);
    assert.equal(resJson.ok, true);
    assert.equal(getEffectiveQuota(resJson.config, 'key-C', 'gpt-4o'), 80);
    assert.equal(getEffectiveQuota(resJson.config, 'key-D', 'gpt-4o'), 40);
    assert.equal(getEffectiveQuota(resJson.config, 'key-D', 'other-model'), 5);
});

test('Per-key per-model quota isolation & automatic cycle reset at 16:00 GMT+8', () => {
    const usage = { cycleKey: '2026-11-28', counts: {} };
    const beforeReset = Date.UTC(2026, 10, 29, 7, 50, 0);
    const afterReset = Date.UTC(2026, 10, 29, 8, 5, 0);

    const cfg = parseQuotaConfig(`
models:
  model-a: 2
  model-b: 5
`).config;

    recordSuccessUsage(usage, 'k1', 'model-a', beforeReset);
    recordSuccessUsage(usage, 'k1', 'model-a', beforeReset);
    assert.equal(getUsageCount(usage, 'k1', 'model-a', beforeReset), 2);
    assert.equal(isQuotaReached(usage, cfg, 'k1', 'model-a', beforeReset), true);
    // model-b on k1 is still independent and under quota
    assert.equal(isQuotaReached(usage, cfg, 'k1', 'model-b', beforeReset), false);
    // k2 on model-a is still independent and under quota
    assert.equal(isQuotaReached(usage, cfg, 'k2', 'model-a', beforeReset), false);

    // After 16:00 GMT+8, counts reset automatically
    assert.equal(getUsageCount(usage, 'k1', 'model-a', afterReset), 0);
    assert.equal(isQuotaReached(usage, cfg, 'k1', 'model-a', afterReset), false);
});

test('executeWithKeyRotation counts only HTTP 2xx, retries on configured status codes, and skips quota-exhausted keys', async () => {
    const root = {};
    const profile = ensureProfileSettings(root, 'prof-1');
    profile.keys = ['k1', 'k2', 'k3'];
    profile.currentKeyIndex = 0;
    profile.rotationMode = 'on-error-or-quota';
    profile.rotateStatusCodes = [429, 401, 403];
    profile.sameKeyRetryStatusCodes = [500, 502, 503, 504];
    profile.maxRetries = 3;
    profile.retryDelayMs = 0;
    profile.parsedQuotaConfig = parseQuotaConfig(`
models:
  gemini-2.5-pro: 1
`).config;

    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    let activeSecret = '';
    const calls = [];

    // 1st request: k1 returns 429 -> should NOT count 2xx, should retry with k2 -> returns 200 -> k2 count becomes 1
    let step = 0;
    const mockFetch1 = async () => {
        calls.push(activeSecret);
        step++;
        if (step === 1) return new Response('rate limit', { status: 429 });
        return new Response('ok', { status: 200 });
    };

    const res1 = await executeWithKeyRotation({
        originalFetch: mockFetch1,
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile,
            usageStore: root.usage,
            secretKey: 'api_key_makersuite',
            model: 'gemini-2.5-pro',
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        now: () => nowMs,
    });

    assert.equal(res1.status, 200);
    assert.deepEqual(calls, ['k1', 'k2']);
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-2.5-pro', nowMs), 0);
    assert.equal(getUsageCount(root.usage, 'k2', 'gemini-2.5-pro', nowMs), 1);

    // 2nd request: k2 has reached quota (1/1), so it must automatically rotate to k3 before sending!
    const calls2 = [];
    const mockFetch2 = async () => {
        calls2.push(activeSecret);
        return new Response('ok', { status: 201 });
    };

    const res2 = await executeWithKeyRotation({
        originalFetch: mockFetch2,
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile,
            usageStore: root.usage,
            secretKey: 'api_key_makersuite',
            model: 'gemini-2.5-pro',
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        now: () => nowMs,
    });

    assert.equal(res2.status, 201);
    assert.deepEqual(calls2, ['k3']);
    assert.equal(getUsageCount(root.usage, 'k3', 'gemini-2.5-pro', nowMs), 1);
});

test('Profile settings are isolated per Connection Profile', () => {
    const root = {};
    const p1 = ensureProfileSettings(root, 'profile-alpha');
    const p2 = ensureProfileSettings(root, 'profile-beta');

    p1.keys.push('alpha-key-1');
    p1.enabled = false;
    p2.keys.push('beta-key-1', 'beta-key-2');

    assert.deepEqual(ensureProfileSettings(root, 'profile-alpha').keys, ['alpha-key-1']);
    assert.equal(ensureProfileSettings(root, 'profile-alpha').enabled, false);
    assert.deepEqual(ensureProfileSettings(root, 'profile-beta').keys, ['beta-key-1', 'beta-key-2']);
    assert.equal(ensureProfileSettings(root, 'profile-beta').enabled, true);
});

test('5xx errors do NOT rotate API keys (same-key retry only), while 4xx rotates', async () => {
    const root = {};
    const profile = ensureProfileSettings(root, 'prof-5xx');
    profile.keys = ['k1', 'k2'];
    profile.currentKeyIndex = 0;
    profile.rotationMode = 'on-error-or-quota';
    profile.rotateStatusCodes = [429, 401, 403];
    profile.sameKeyRetryStatusCodes = [500, 502, 503, 504];
    profile.maxRetries = 3;
    profile.retryDelayMs = 0;

    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    let activeSecret = '';
    const calls = [];
    let step = 0;

    // step 1: k1 gets 503 -> should retry with SAME key k1 (NO rotation)
    // step 2: k1 gets 429 -> should rotate to k2
    // step 3: k2 gets 200 -> succeeds and counts only k2
    const mockFetch = async () => {
        calls.push(activeSecret);
        step++;
        if (step === 1) return new Response('upstream 503', { status: 503 });
        if (step === 2) return new Response('rate limit 429', { status: 429 });
        return new Response('ok', { status: 200 });
    };

    const notifications = [];
    const res = await executeWithKeyRotation({
        originalFetch: mockFetch,
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile,
            usageStore: root.usage,
            secretKey: 'api_key_makersuite',
            model: 'gemini-2.5-flash',
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        onRetryNotification: (info) => notifications.push(info),
        now: () => nowMs,
    });

    assert.equal(res.status, 200);
    assert.deepEqual(calls, ['k1', 'k1', 'k2']);
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-2.5-flash', nowMs), 0);
    assert.equal(getUsageCount(root.usage, 'k2', 'gemini-2.5-flash', nowMs), 1);
    assert.deepEqual(notifications, [
        { type: 'same-key', statusCode: 503, attempt: 1, maxRetries: 3 },
        { type: 'rotate', statusCode: 429, attempt: 2, maxRetries: 3, keyRetryIndex: 1, keyMax: 1, nextKey: 'k2' },
    ]);
});

test('merge_models merges usage counts and shared quota across specified models', async () => {
    const root = {};
    const profile = ensureProfileSettings(root, 'prof-merge');
    profile.keys = ['k1', 'k2'];
    profile.currentKeyIndex = 0;
    profile.rotationMode = 'on-error-or-quota';
    profile.parsedQuotaConfig = parseQuotaConfig(`
models:
  flash_pool: 2
  gemini-2.5-flash: 3
merge_models:
  flash_pool:
    - gemini-3.8-flash
    - gemini-3.6-flash
  gemini-2.5-flash-preview: gemini-2.5-flash
`).config;

    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    let activeSecret = '';
    const calls = [];
    const mockFetch = async () => {
        calls.push(activeSecret);
        return new Response('ok', { status: 200 });
    };

    const sendWithModel = (model) => executeWithKeyRotation({
        originalFetch: mockFetch,
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile,
            usageStore: root.usage,
            secretKey: 'api_key_makersuite',
            model,
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        now: () => nowMs,
    });

    // 1st call: gemini-3.8-flash on k1 -> flash_pool usage = 1/2
    await sendWithModel('gemini-3.8-flash');
    // 2nd call: gemini-3.6-flash on k1 -> shares flash_pool usage = 2/2 (now exhausted for k1!)
    await sendWithModel('gemini-3.6-flash');
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-3.8-flash', nowMs, profile.parsedQuotaConfig), 2);
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-3.6-flash', nowMs, profile.parsedQuotaConfig), 2);
    assert.equal(isQuotaReached(root.usage, profile.parsedQuotaConfig, 'k1', 'gemini-3.8-flash', nowMs), true);

    // 3rd call: gemini-3.8-flash must auto-rotate to k2 because flash_pool on k1 is full
    await sendWithModel('gemini-3.8-flash');
    assert.deepEqual(calls, ['k1', 'k1', 'k2']);

    // Direct alias mapping: gemini-2.5-flash-preview merges into gemini-2.5-flash (quota 3)
    recordSuccessUsage(root.usage, 'k1', 'gemini-2.5-flash-preview', nowMs, profile.parsedQuotaConfig);
    recordSuccessUsage(root.usage, 'k1', 'gemini-2.5-flash', nowMs, profile.parsedQuotaConfig);
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-2.5-flash', nowMs, profile.parsedQuotaConfig), 2);
    assert.equal(getEffectiveQuota(profile.parsedQuotaConfig, 'k1', 'gemini-2.5-flash-preview'), 3);
});

test('reloadUsageStore re-reads fresh cross-user usage before selecting a key', async () => {
    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    // Simulate shared server/cross-user store
    const sharedServerStore = {
        cycleKey: '2026-11-29',
        counts: { k1: { 'gemini-2.5-flash': 1 } }, // Another user already used k1 once!
    };

    const userBRoot = {};
    const userBProfile = ensureProfileSettings(userBRoot, 'prof-shared');
    userBProfile.keys = ['k1', 'k2'];
    userBProfile.currentKeyIndex = 0;
    userBProfile.rotationMode = 'on-error-or-quota';
    userBProfile.parsedQuotaConfig = parseQuotaConfig(`
models:
  gemini-2.5-flash: 1
`).config;

    // User B's local stale usageStore thinks k1 has 0 usage,
    // but reloadUsageStore fetches the fresh sharedServerStore before key selection!
    let activeSecret = '';
    const calls = [];
    const res = await executeWithKeyRotation({
        originalFetch: async () => {
            calls.push(activeSecret);
            return new Response('ok', { status: 200 });
        },
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile: userBProfile,
            usageStore: userBRoot.usage,
            secretKey: 'api_key_makersuite',
            model: 'gemini-2.5-flash',
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        reloadUsageStore: async () => JSON.parse(JSON.stringify(sharedServerStore)),
        commitUsageIncrement: async (apiKey, modelKey) => {
            sharedServerStore.counts[apiKey] = sharedServerStore.counts[apiKey] || {};
            sharedServerStore.counts[apiKey][modelKey] = (sharedServerStore.counts[apiKey][modelKey] || 0) + 1;
        },
        now: () => nowMs,
    });

    assert.equal(res.status, 200);
    // Must skip k1 (exhausted by User A) and use k2!
    assert.deepEqual(calls, ['k2']);
    assert.equal(sharedServerStore.counts.k2['gemini-2.5-flash'], 1);
});

test('summarizeConfiguredModelsQuota aggregates usage and quota across all keys', () => {
    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    const config = parseQuotaConfig(`
models:
  flash_pool: 20
  gemini-2.5-flash: 10
merge_models:
  flash_pool:
    - gemini-3.8-flash
    - gemini-3.6-flash
keys:
  k1:
    gemini-2.5-flash: 30
`).config;

    const usageStore = {
        cycleKey: '2026-11-29',
        counts: {
            k1: { flash_pool: 5, 'gemini-2.5-flash': 12 },
            k2: { flash_pool: 3, 'gemini-2.5-flash': 4 },
        },
    };

    const summary = summarizeConfiguredModelsQuota({
        keys: ['k1', 'k2'],
        usageStore,
        config,
        nowMs,
    });

    assert.deepEqual(summary, [
        {
            bucket: 'flash_pool',
            members: ['gemini-3.8-flash', 'gemini-3.6-flash'],
            totalUsed: 8,
            totalQuota: 40,
            hasUnlimited: false,
        },
        {
            bucket: 'gemini-2.5-flash',
            members: [],
            totalUsed: 16,
            totalQuota: 40,
            hasUnlimited: false,
        },
    ]);
});

test('preserved upstream status drives rotation through a rewritten HTTP 200', async () => {
    const root = {};
    const profile = ensureProfileSettings(root, 'relay');
    Object.assign(profile, { keys: ['first', 'second'], rotationMode: 'on-error-or-quota', retryDelayMs: 0 });
    const scope = {};
    const init = { method: 'POST', body: '{}', [Symbol.for('st-key-rotator.request-scope')]: scope };
    const attemptedKeys = [];
    const countedKeys = [];
    let activeKey;
    const response = await executeWithKeyRotation({
        input: '/api/backends/chat-completions/generate',
        init,
        getProfileContext: () => ({ enabled: true, profile, usageStore: root.usage, secretKey: 'provider', model: 'model' }),
        applySecretKey: async (_provider, key) => { activeKey = key; },
        commitUsageIncrement: async key => { countedKeys.push(key); },
        originalFetch: async (_input, options) => {
            assert.equal(options[Symbol.for('st-key-rotator.request-scope')], scope);
            attemptedKeys.push(activeKey);
            return activeKey === 'first'
                ? new Response('{"error":true}', { headers: { 'X-ST-Upstream-Status': '429' } })
                : new Response('success');
        },
    });
    assert.equal(await response.text(), 'success');
    assert.deepEqual(attemptedKeys, ['first', 'second']);
    assert.deepEqual(countedKeys, ['second']);
});

test('when every key is exhausted the final upstream error body remains readable', async () => {
    const root = {};
    const profile = ensureProfileSettings(root, 'relay');
    Object.assign(profile, { keys: ['only'], retryDelayMs: 0 });
    const response = await executeWithKeyRotation({
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({ enabled: true, profile, usageStore: root.usage, secretKey: 'provider', model: 'model' }),
        originalFetch: async () => new Response('rate limit details', { status: 429 }),
    });
    assert.equal(response.status, 429);
    assert.equal(await response.text(), 'rate limit details');
});

test('countErrorStatusCodes also counts specified error status codes toward quota', async () => {
    const nowMs = Date.UTC(2026, 10, 29, 9, 0, 0);
    const root = {};
    const profile = ensureProfileSettings(root, 'prof-count-err');
    profile.keys = ['k1', 'k2'];
    profile.currentKeyIndex = 0;
    profile.rotationMode = 'on-error-or-quota';
    profile.rotateStatusCodes = [429];
    profile.sameKeyRetryStatusCodes = [];
    profile.countErrorStatusCodes = [400, 429];
    profile.maxRetries = 2;
    profile.retryDelayMs = 0;
    profile.parsedQuotaConfig = parseQuotaConfig(`
models:
  gemini-2.5-flash: 1
`).config;

    let activeSecret = '';
    const calls = [];
    let step = 0;
    const mockFetch = async () => {
        calls.push(activeSecret);
        step++;
        if (step === 1) return new Response('bad request', { status: 400 });
        return new Response('ok', { status: 200 });
    };

    const runReq = () => executeWithKeyRotation({
        originalFetch: mockFetch,
        input: '/api/backends/chat-completions/generate',
        init: { method: 'POST', body: '{}' },
        getProfileContext: () => ({
            enabled: true,
            profile,
            usageStore: root.usage,
            secretKey: 'api_key_makersuite',
            model: 'gemini-2.5-flash',
            save: () => {},
        }),
        applySecretKey: async (_sk, key) => { activeSecret = key; },
        now: () => nowMs,
    });

    const r1 = await runReq();
    assert.equal(r1.status, 400);
    assert.equal(getUsageCount(root.usage, 'k1', 'gemini-2.5-flash', nowMs), 1);

    const r2 = await runReq();
    assert.equal(r2.status, 200);
    assert.deepEqual(calls, ['k1', 'k2']);
    assert.equal(getUsageCount(root.usage, 'k2', 'gemini-2.5-flash', nowMs), 1);
});
