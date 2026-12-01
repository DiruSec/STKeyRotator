import { createHash } from 'node:crypto';
import {
    classifyGeminiQuota,
    countsTowardsQuota,
    GEMINI_QUOTA_HEADER,
    GENERATION_SKIPPED_HEADER,
    getGeminiRetryAt,
    INPUT_EXCEEDS_TPM,
    LOCAL_GENERATION_SKIPPED,
    LOCAL_MINUTE_LIMIT,
    parseGeminiError,
    readGeminiError,
} from '../client/gemini-quota.js';

const WINDOW_MS = 60_000;
let nextSweep = 0;
const windows = new Map();

function removeExpired(state, now) {
    if (state.responses[0]?.at <= now - WINDOW_MS) {
        const firstActive = state.responses.findIndex(entry => entry.at > now - WINDOW_MS);
        if (firstActive < 0) state.responses.length = 0;
        else state.responses.splice(0, firstActive);
    }
    for (const [kind, until] of state.cooldowns) {
        if (until <= now) state.cooldowns.delete(kind);
    }
}

function getState(apiKey, bucket, now) {
    if (now >= nextSweep) {
        for (const [id, state] of windows) {
            removeExpired(state, now);
            if (!state.responses.length && !state.pendingRequests && !state.cooldowns.size) windows.delete(id);
        }
        nextSweep = now + WINDOW_MS;
    }
    const hash = createHash('sha256').update(apiKey).digest('hex');
    const id = `${hash}:${bucket}`;
    if (!windows.has(id)) windows.set(id, { responses: [], pendingRequests: 0, pendingTokens: 0, cooldowns: new Map() });
    const state = windows.get(id);
    removeExpired(state, now);
    return state;
}

function windowBlockedUntil(responses, limit, pendingAndIncoming, weight) {
    if (!limit) return 0;
    let required = responses.reduce((sum, entry) => sum + weight(entry), pendingAndIncoming);
    if (required <= limit) return 0;
    for (const entry of responses) {
        required -= weight(entry);
        if (required <= limit) return entry.at + WINDOW_MS;
    }
    return Infinity;
}

function blockedUntil(state, { rpm, tpm }, tokens) {
    const limits = new Map(state.cooldowns);
    for (const [kind, until] of [
        ['RPM', windowBlockedUntil(state.responses, rpm, state.pendingRequests + 1, () => 1)],
        ['TPM', windowBlockedUntil(state.responses, tpm, state.pendingTokens + tokens, entry => entry.tokens)],
    ]) {
        if (until) limits.set(kind, Math.max(until, limits.get(kind) ?? 0));
    }
    return limits;
}

function replySkipped(response, status, message, type = LOCAL_GENERATION_SKIPPED, details = {}) {
    response.set(GENERATION_SKIPPED_HEADER, type === INPUT_EXCEEDS_TPM ? type : '1');
    response.status(status).json({ error: { message, type, ...details } });
}

function rejectWindow(response, limits, now) {
    const kinds = Array.from(limits.keys());
    const retryAt = Math.max(...limits.values());
    response.set(GEMINI_QUOTA_HEADER, kinds.join(','));
    if (Number.isFinite(retryAt)) response.set('Retry-After', String(Math.ceil((retryAt - now) / 1000)));
    replySkipped(response, 429, `Gemini ${kinds.join('/')} limit reached for this API key and model.`,
        LOCAL_MINUTE_LIMIT, { quotaKinds: kinds });
}

/**
 * Called just before SillyTavern sends the final Gemini Developer API payload.
 * A denied request is answered here. Otherwise the synchronous reservation and
 * start of generateContent share the same turn of the server event loop.
 */
export async function fetchGeminiWithQuota({
    limitsHeader, apiKey, model, url, body, headers, signal, response, fetch, now = Date.now,
}) {
    const generate = () => fetch(url, {
        method: 'POST', headers, signal, body: JSON.stringify(body),
    });
    if (limitsHeader === undefined) return generate();

    const limitParts = /^(\d+,\d+(?:,[1-5]\d{2})*)(?:;([^;]+))?$/.exec(limitsHeader);
    if (!limitParts) {
        replySkipped(response, 400, 'Invalid Gemini minute limits.');
        return;
    }
    const [, limits, bucket = encodeURIComponent(model)] = limitParts;
    const [rpm, tpm, ...countErrorCodes] = limits.split(',').map(Number);
    if (![rpm, tpm].every(Number.isSafeInteger) || new URL(url).origin !== 'https://generativelanguage.googleapis.com') {
        replySkipped(response, 400, 'Gemini minute limits require the direct Gemini Developer API and integer limits.');
        return;
    }

    let tokens = 0;
    if (tpm > 0) {
        const countUrl = new URL(url);
        countUrl.pathname = countUrl.pathname.replace(/:[^/]+$/, ':countTokens');
        countUrl.search = '';
        const count = await fetch(countUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            signal,
            body: JSON.stringify({ generateContentRequest: { ...body, model: `models/${model}` } }),
        });
        if (!count.ok) {
            const retryAfter = count.headers.get('Retry-After');
            if (retryAfter) response.set('Retry-After', retryAfter);
            const error = parseGeminiError(await count.text());
            replySkipped(response, count.status, `Gemini countTokens failed (HTTP ${count.status}): ${error?.message ?? count.statusText}`);
            return;
        }
        const result = await count.json();
        if (!Number.isSafeInteger(result.totalTokens) || result.totalTokens < 0) {
            replySkipped(response, 502, 'Gemini countTokens returned an invalid totalTokens.');
            return;
        }
        tokens = result.totalTokens;
        if (tokens > tpm) {
            replySkipped(response, 413, `Gemini model ${model} has a TPM limit of ${tpm}, but this input contains ${tokens} tokens.`,
                INPUT_EXCEEDS_TPM);
            return;
        }
    }

    signal?.throwIfAborted();
    const sentAt = now();
    const state = getState(apiKey, bucket, sentAt);
    const blocked = blockedUntil(state, { rpm, tpm }, tokens);
    if (blocked.size) {
        rejectWindow(response, blocked, sentAt);
        return;
    }

    state.pendingRequests++;
    state.pendingTokens += tokens;
    let upstream;
    let receivedAt;
    try {
        upstream = await generate();
        receivedAt = now();
        if (countsTowardsQuota(upstream.status, countErrorCodes)) {
            state.responses.push({ at: receivedAt, tokens });
        }
    } finally {
        state.pendingRequests--;
        state.pendingTokens -= tokens;
    }
    if (upstream.status === 429) {
        const error = await readGeminiError(upstream);
        const kinds = classifyGeminiQuota(error);
        if (kinds.length) response.set(GEMINI_QUOTA_HEADER, kinds.join(','));
        const retryAt = getGeminiRetryAt(upstream, error, receivedAt);
        if (retryAt > receivedAt) {
            response.set('Retry-After', String(Math.ceil((retryAt - receivedAt) / 1000)));
            const current = getState(apiKey, bucket, now());
            for (const kind of kinds) {
                if (kind !== 'RPD') current.cooldowns.set(kind, Math.max(retryAt, current.cooldowns.get(kind) ?? 0));
            }
        }
    }
    return upstream;
}
