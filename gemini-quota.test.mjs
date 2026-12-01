import assert from 'node:assert/strict';
import test from 'node:test';

import { ensureProfileSettings, executeWithKeyRotation, getGeminiMinuteLimits, parseQuotaConfig } from './client/core.js';
import {
    GENERATION_SKIPPED_HEADER,
    GEMINI_QUOTA_HEADER,
    GEMINI_LIMITS_HEADER,
    INPUT_EXCEEDS_TPM,
    buildGeminiRequestHeaders,
    LOCAL_MINUTE_LIMIT,
    readGeminiFailure,
} from './client/gemini-quota.js';
import { fetchGeminiWithQuota } from './server/gemini-quota.js';

const MODEL = 'gemini-4-hydrogen';
const BODY = {
    contents: [{ parts: [{ text: 'Test prompt' }], role: 'user' }],
    systemInstruction: { parts: [{ text: 'Test rules' }] },
    generationConfig: { maxOutputTokens: 200 },
};
const QUOTA_IDS = {
    TPM: 'GenerateContentInputTokensPerModelPerMinute',
    RPM: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
    RPD: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
};

function geminiError(kinds, retryDelay) {
    const details = [{
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: kinds.map(kind => ({
            quotaId: QUOTA_IDS[kind],
            quotaMetric: `generativelanguage.googleapis.com/generate_content_free_tier_${kind === 'TPM' ? 'input_token_count' : 'requests'}`,
        })),
    }];
    if (retryDelay) details.push({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay });
    return { error: { code: 429, status: 'RESOURCE_EXHAUSTED', details } };
}

function makeRequests(apiKey, limitsHeader, upstream, { model = MODEL, start = 100_000 } = {}) {
    let time = start;
    const calls = [];
    function request() {
        const headers = new Headers();
        const sent = {
            headers,
            set(name, value) { headers.set(name, value); },
            status(status) { this.statusCode = status; return this; },
            json(body) { this.body = body; },
        };
        const result = fetchGeminiWithQuota({
            limitsHeader, apiKey, model, body: BODY, headers: { 'Content-Type': 'application/json' },
            url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?key=${apiKey}&alt=sse`,
            now: () => time,
            response: sent,
            fetch: async (url, options) => {
                calls.push({ url: new URL(url), options });
                return upstream(calls.at(-1));
            },
        });
        return result.then(response => response ?? Response.json(sent.body, { headers, status: sent.statusCode }));
    }
    return { request, calls, advance: ms => { time += ms; } };
}

test('minute configuration resolves both limits by model and rejects key overrides', () => {
    const parsed = parseQuotaConfig(`
minute_limits:
  default:
    rpm: 10
  models:
    ${MODEL}:
      rpm: 3
      tpm: 250000
    gemini-other:
      rpm: 0
`);
    assert.equal(parsed.ok, true);
    assert.deepEqual(getGeminiMinuteLimits(parsed.config, MODEL), { bucket: MODEL, rpm: 3, tpm: 250000 });
    assert.deepEqual(getGeminiMinuteLimits(parsed.config, 'gemini-other'), { bucket: 'gemini-other', rpm: 0, tpm: 0 });
    assert.deepEqual(getGeminiMinuteLimits(parsed.config, 'gemini-unlisted'), { bucket: 'gemini-unlisted', rpm: 10, tpm: 0 });
    assert.equal(parseQuotaConfig('{"minute_limits":{"default":{"tpm":-1}}}').ok, false);
    const invalid = parseQuotaConfig('{"minute_limits":{"keys":{"k1":{"default":{"rpm":5}}}}}');
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /minute_limits\.models/);
});

test('merged models resolve RPM and TPM limits from a single group', () => {
    const { config } = parseQuotaConfig(`
minute_limits:
  models:
    3.8-flash:
      rpm: 5
      tpm: 250000
    gemini-3.7-flash:
      rpm: 99
merge_models:
  3.8-flash:
    - gemini-3.8-flash
    - gemini-3.7-flash
`);
    const shared = { bucket: '3.8-flash', rpm: 5, tpm: 250000 };
    assert.deepEqual(getGeminiMinuteLimits(config, 'gemini-3.8-flash'), shared);
    assert.deepEqual(getGeminiMinuteLimits(config, 'gemini-3.7-flash'), shared);
});

test('merged models debit the same RPM and TPM windows per Key', async () => {
    const upstream = ({ url }) => url.pathname.endsWith(':countTokens')
        ? Response.json({ totalTokens: 60 })
        : new Response('ok');
    for (const [kind, limits] of [['RPM', '1,0'], ['TPM', '0,100']]) {
        const model = 'gemini-3.7-flash';
        const group = `${limits};3.8-flash`;
        const key = `merged-${kind}`;
        const firstModel = makeRequests(key, group, upstream, { model: 'gemini-3.8-flash' });
        const secondModel = makeRequests(key, group, upstream, { model });
        const secondKey = makeRequests(`${key}-other`, group, upstream, { model });

        assert.equal((await firstModel.request()).status, 200);
        const denied = await secondModel.request();
        assert.equal(denied.status, 429);
        assert.equal(denied.headers.get(GEMINI_QUOTA_HEADER), kind);
        assert.equal((await secondKey.request()).status, 200);
        if (kind === 'TPM') {
            const [count] = secondModel.calls;
            assert.match(count.url.pathname, /gemini-3\.7-flash:countTokens$/);
            assert.equal(JSON.parse(count.options.body).generateContentRequest.model, `models/${model}`);
        }
        secondModel.advance(60_000);
        assert.equal((await secondModel.request()).status, 200);
    }
});

test('Gemini request headers survive the BackgroundGen merge with a single CSRF token', () => {
    const tavernHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'current-csrf-token' };
    for (const requestHeaders of [tavernHeaders, new Headers(tavernHeaders), Object.entries(tavernHeaders)]) {
        const headers = buildGeminiRequestHeaders(requestHeaders, tavernHeaders, '5,250000;3.8-flash');
        const relayHeaders = new Headers({ ...tavernHeaders, ...headers });
        assert.equal(relayHeaders.get('X-CSRF-Token'), 'current-csrf-token');
        assert.equal(relayHeaders.get('Content-Type'), 'application/json');
        assert.equal(relayHeaders.get(GEMINI_LIMITS_HEADER), '5,250000;3.8-flash');
    }
});

test('Gemini classifies structured TPM, RPM and RPD independently and keeps the response readable', async () => {
    for (const kinds of [['TPM'], ['RPM'], ['RPD'], ['TPM', 'RPD']]) {
        const body = geminiError(kinds);
        const response = Response.json(body, { status: 500, headers: { 'X-ST-Upstream-Status': '429' } });
        assert.deepEqual((await readGeminiFailure(response, 429)).quotaKinds, kinds);
        assert.deepEqual(await response.json(), body);
    }
    assert.deepEqual((await readGeminiFailure(Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }), 429)).quotaKinds, []);
});

test('RPM admits a fresh request when the oldest attempt exits its own 60-second window', async () => {
    const { request, calls, advance } = makeRequests('rpm-key', '2,0', () => new Response('ok'));
    assert.equal((await request()).status, 200);
    advance(40_000);
    assert.equal((await request()).status, 200);
    advance(19_000);
    const denied = await request();
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get(GEMINI_QUOTA_HEADER), 'RPM');
    assert.equal(denied.headers.get('Retry-After'), '1');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ url }) => url.pathname.endsWith(':streamGenerateContent')));
    const secondKey = makeRequests('rpm-other-key', '2,0', () => new Response('ok'), { start: 159_000 });
    assert.equal((await secondKey.request()).status, 200);
    advance(1_000);
    assert.equal((await request()).status, 200);
    assert.equal((await request()).status, 429);
});

test('TPM uses the final Gemini payload and reserves atomically across concurrent requests', async () => {
    const upstream = ({ url }) => url.pathname.endsWith(':countTokens')
        ? Response.json({ totalTokens: 60 })
        : new Response('stream');
    const { request, calls } = makeRequests('tpm-key', '0,100', upstream);
    const results = await Promise.all([request(), request()]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 429]);
    assert.equal(results.find(result => result.status === 429).headers.get(GEMINI_QUOTA_HEADER), 'TPM');
    assert.equal(calls.filter(({ url }) => url.pathname.endsWith(':streamGenerateContent')).length, 1);
    const count = calls.find(({ url }) => url.pathname.endsWith(':countTokens'));
    assert.equal(count.url.search, '');
    assert.equal(count.options.headers['x-goog-api-key'], 'tpm-key');
    assert.deepEqual(JSON.parse(count.options.body), { generateContentRequest: { ...BODY, model: `models/${MODEL}` } });
    const secondKey = makeRequests('tpm-other-key', '0,100', upstream);
    assert.equal((await secondKey.request()).status, 200);
    const secondModel = makeRequests('tpm-key', '0,100', upstream, { model: 'gemini-other' });
    assert.equal((await secondModel.request()).status, 200);
});

test('Google RetryInfo cools down the minute bucket while RPD is reported separately', async () => {
    for (const kind of ['TPM', 'RPM', 'RPD']) {
        const { request, calls, advance } = makeRequests(`upstream-${kind}`, '10,0', () =>
            Response.json(geminiError([kind], '2.5s'), { status: 429 }));
        const upstream = await request();
        assert.deepEqual((await readGeminiFailure(upstream, 429)).quotaKinds, [kind]);
        const next = await request();
        if (kind === 'RPD') {
            assert.equal(calls.length, 2);
        } else {
            assert.equal(calls.length, 1);
            assert.equal(next.headers.get('Retry-After'), '3');
            assert.equal(next.headers.get(GEMINI_QUOTA_HEADER), kind);
            advance(2_500);
            await request();
            assert.equal(calls.length, 2);
        }
    }
});

test('a failed countTokens request returns a visible error and never generates', async () => {
    const { request, calls } = makeRequests('count-error-key', '0,100', () =>
        Response.json({ error: { message: 'Model unavailable' } }, { status: 400 }));
    const response = await request();
    assert.equal(response.status, 400);
    assert.equal(response.headers.get(GENERATION_SKIPPED_HEADER), '1');
    const body = await response.json();
    assert.match(body.error.message, /countTokens.*Model unavailable/);
    assert.equal(calls.length, 1);
    const relayed = new Response(JSON.stringify(body), { status: response.status });
    assert.equal((await readGeminiFailure(relayed, relayed.status)).generationSkipped, true);
});

test('local minute denial rotates using the pinned vault entry and does not debit daily usage', async () => {
    const root = {};
    const profile = ensureProfileSettings(root);
    Object.assign(profile, { keys: ['a', 'b'], rotationMode: 'on-error-or-quota', maxRetries: 0, rotateStatusCodes: [401], countErrorStatusCodes: [429] });
    const counted = [];
    const attempted = [];
    const notifications = [];
    const response = await executeWithKeyRotation({
        init: { method: 'POST' },
        getProfileContext: () => ({
            enabled: true, profile, usageStore: root.usage, secretKey: 'api_key_makersuite', model: MODEL,
        }),
        applySecretKey: async (_secret, key) => `vault:${key}`,
        prepareRequest: (init, _key, vaultId) => ({ ...init, body: vaultId }),
        commitUsageIncrement: async key => { counted.push(key); },
        onRetryNotification: notification => { notifications.push(notification); },
        originalFetch: async (_input, init) => {
            attempted.push(init.body);
            return init.body === 'vault:a'
                ? new Response('Local limit', { status: 429, headers: {
                    [GENERATION_SKIPPED_HEADER]: '1', [GEMINI_QUOTA_HEADER]: 'TPM',
                } })
                : new Response('ok');
        },
    });
    assert.equal(await response.text(), 'ok');
    assert.deepEqual(attempted, ['vault:a', 'vault:b']);
    assert.deepEqual(counted, ['b']);
    assert.deepEqual(notifications, []);
});


test('Gemini aggregates only confirmed quota exhaustion across every Key', async () => {
    const cases = [
        { replies: ['local TPM', 'local RPM'], expected: ['all minute'], maxRetries: 0 },
        { replies: ['remote RPM', 'local TPM'], expected: ['rotate RPM', 'all minute'] },
        { replies: ['local TPM', 'remote RPD'], expected: ['all daily'] },
        { replies: ['remote RPD', 'local RPM'], expected: ['rotate RPD', 'all daily'] },
        { replies: ['remote RPD', 'remote RPD'], expected: ['rotate RPD', 'all daily'] },
        { replies: ['local TPM', 'daily quota'], expected: ['all daily'] },
        { replies: ['local RPM', 'unknown 429'], expected: [] },
        { replies: ['local TPM', '403'], expected: [] },
        { replies: ['remote TPM', 'untried'], expected: ['final TPM'], maxRetries: 0 },
        { replies: ['remote RPM', 'ok'], expected: ['rotate RPM'] },
    ];
    for (const { replies, expected, maxRetries = 3 } of cases) {
        const root = {};
        const profile = ensureProfileSettings(root);
        const nowMs = Date.UTC(2026, 11, 2, 6);
        Object.assign(profile, { keys: ['a', 'b'], rotationMode: 'on-error-or-quota', maxRetries, retryDelayMs: 0 });
        if (replies[1] === 'daily quota') {
            profile.parsedQuotaConfig = parseQuotaConfig('{"keys":{"b":1}}').config;
            root.usage = { cycleKey: '2026-12-01', counts: { b: { [MODEL]: 1 } } };
        }
        const notifications = [];
        let activeKey;
        await executeWithKeyRotation({
            getProfileContext: () => ({
                enabled: true, profile, usageStore: root.usage, secretKey: 'api_key_makersuite', model: MODEL,
            }),
            applySecretKey: async (_secret, key) => { activeKey = key; },
            now: () => nowMs,
            onRetryNotification: ({ quotaKinds }) => {
                if (quotaKinds) notifications.push(`rotate ${quotaKinds.join('/')}`);
            },
            onGeminiQuotaExhausted: kinds => { notifications.push(`final ${kinds.join('/')}`); },
            onAllGeminiQuotasExhausted: ({ hasDailyQuota }) => {
                notifications.push(hasDailyQuota ? 'all daily' : 'all minute');
            },
            originalFetch: async () => {
                const [source, kind] = replies[profile.keys.indexOf(activeKey)].split(' ');
                switch (source) {
                    case 'local':
                        return Response.json({ error: { message: 'Local limit', type: LOCAL_MINUTE_LIMIT, quotaKinds: [kind] } }, {
                            status: 429,
                            headers: { 'Content-Type': 'application/json' },
                        });
                    case 'remote': return Response.json(geminiError([kind]), { status: 429 });
                    case 'unknown': return new Response('unknown limit', { status: 429 });
                    case '403': return new Response('Forbidden', { status: 403 });
                    case 'ok': return new Response('ok');
                    default: assert.fail(`Unexpected request to ${activeKey} (${source})`);
                }
            },
        });
        assert.deepEqual(notifications, expected, replies.join(', '));
    }
});


test('one input over the model TPM limit stops rotation before generation even with a full RPM window', async () => {
    let tokens = 100;
    const { request, calls } = makeRequests('oversize-tpm-key', '1,100', ({ url }) =>
        url.pathname.endsWith(':countTokens') ? Response.json({ totalTokens: tokens }) : new Response('ok'));
    assert.equal((await request()).status, 200);

    tokens = 101;
    const root = {};
    const profile = ensureProfileSettings(root);
    Object.assign(profile, {
        keys: ['oversize-tpm-key', 'other-key'],
        rotationMode: 'on-error-or-quota',
        rotateStatusCodes: [413],
        countErrorStatusCodes: [413],
    });
    const selected = [];
    const counted = [];
    const notifications = [];
    const response = await executeWithKeyRotation({
        getProfileContext: () => ({
            enabled: true, profile, usageStore: root.usage, secretKey: 'api_key_makersuite', model: MODEL,
        }),
        applySecretKey: async (_secret, key) => { selected.push(key); },
        commitUsageIncrement: async key => { counted.push(key); },
        originalFetch: async () => {
            const response = await request();
            return new Response(response.body, { status: response.status });
        },
        onInputExceedsTpm: () => { notifications.push('input'); },
    });

    assert.deepEqual(notifications, ['input']);
    assert.equal(response.status, 413);
    assert.equal(response.headers.get('Retry-After'), null);
    const { error } = await response.json();
    assert.equal(error.type, INPUT_EXCEEDS_TPM);
    assert.match(error.message, /limit of 100.*101 tokens/);
    assert.deepEqual(selected, ['oversize-tpm-key']);
    assert.deepEqual(counted, []);
    assert.equal(calls.filter(({ url }) => url.pathname.endsWith(':streamGenerateContent')).length, 1);
    assert.equal(calls.filter(({ url }) => url.pathname.endsWith(':countTokens')).length, 2);
});


test('the 60-second window starts when streaming response headers arrive and needs no stream completion', async () => {
    let startStream;
    const upstream = new Promise(resolve => { startStream = resolve; });
    let started = false;
    const { request, advance } = makeRequests('stream-timestamp-key', '1,0', () => {
        if (started) return new Response('next');
        started = true;
        return upstream;
    }, { start: 300_000 });
    const first = request();
    advance(65_000);
    const pending = await request();
    assert.equal(pending.status, 429);
    assert.equal(pending.headers.get('Retry-After'), null);

    startStream(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    const streamResponse = await first;
    advance(59_000);
    const blocked = await request();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('Retry-After'), '1');
    advance(1000);
    assert.equal((await request()).status, 200);
    await streamResponse.body.cancel();
});

test('the response status controls both RPM and TPM accounting', async () => {
    for (const { metric, limits, exhausted } of [
        { metric: 'RPM', limits: '1,0', exhausted: 'RPM' },
        { metric: 'TPM', limits: '0,100', exhausted: 'TPM' },
    ]) {
        const upstream = ({ url }) => url.pathname.endsWith(':countTokens')
            ? Response.json({ totalTokens: 60 })
            : new Response('Generation rejected', { status: 503 });
        const ignored = makeRequests(`uncounted-${metric}-key`, limits, upstream);
        assert.equal((await ignored.request()).status, 503);
        assert.equal((await ignored.request()).status, 503);

        const counted = makeRequests(`counted-${metric}-key`, `${limits},503`, upstream);
        assert.equal((await counted.request()).status, 503);
        const blocked = await counted.request();
        assert.equal(blocked.status, 429);
        assert.equal(blocked.headers.get(GEMINI_QUOTA_HEADER), exhausted);
    }
});

test('a failed fetch releases reserved usage without recording a response', async () => {
    let fail = true;
    const { request } = makeRequests('network-failure-key', '1,0,503', () => {
        if (fail) throw new Error('connection reset');
        return new Response('ok');
    });
    await assert.rejects(request(), /connection reset/);
    fail = false;
    assert.equal((await request()).status, 200);
    assert.equal((await request()).status, 429);
});
