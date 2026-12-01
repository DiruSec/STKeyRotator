export const GEMINI_QUOTA_HEADER = 'X-ST-Gemini-Quota';
export const GEMINI_LIMITS_HEADER = 'X-ST-Gemini-Minute-Limits';
export const GENERATION_SKIPPED_HEADER = 'X-ST-Generation-Skipped';

export const INPUT_EXCEEDS_TPM = 'input_exceeds_tpm';
export const LOCAL_MINUTE_LIMIT = 'st_key_rotator_minute_limit';
export const LOCAL_GENERATION_SKIPPED = 'st_key_rotator_generation_skipped';

const QUOTA_KINDS = ['TPM', 'RPM', 'RPD'];

export function countsTowardsQuota(status, countErrorCodes) {
    return (status >= 200 && status < 300) || countErrorCodes.includes(status);
}

function quotaDetails(error) {
    return Array.isArray(error?.details) ? error.details : [];
}

export function classifyGeminiQuota(error) {
    const kinds = new Set();
    for (const detail of quotaDetails(error)) {
        if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.QuotaFailure' || !Array.isArray(detail.violations)) continue;
        for (const violation of detail.violations) {
            const identifiers = [violation?.quotaId, violation?.quotaMetric]
                .filter(value => typeof value === 'string')
                .map(value => value.replace(/[_-]/g, ''));
            if (identifiers.some(value => /InputTokens?.*PerMinute/i.test(value))) kinds.add('TPM');
            if (identifiers.some(value => /Requests.*PerMinute/i.test(value))) kinds.add('RPM');
            if (identifiers.some(value => /Requests.*PerDay/i.test(value))) kinds.add('RPD');
        }
    }
    return QUOTA_KINDS.filter(kind => kinds.has(kind));
}

export function parseGeminiError(text) {
    try {
        return JSON.parse(text)?.error;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return undefined;
    }
}

export async function readGeminiError(response) {
    return parseGeminiError(await response.clone().text());
}

export function buildGeminiRequestHeaders(original, tavernHeaders, limits) {
    const tavernNames = new Map(Object.keys(tavernHeaders).map(name => [name.toLowerCase(), name]));
    const headers = new Headers(original);
    headers.set(GEMINI_LIMITS_HEADER, limits);
    // BackgroundGen merges these into SillyTavern's headers before constructing the fetch.
    return Object.fromEntries(Array.from(headers, ([name, value]) => [tavernNames.get(name) ?? name, value]));
}

export async function readGeminiFailure(response, status) {
    const error = await readGeminiError(response);
    const localWindow = error?.type === LOCAL_MINUTE_LIMIT;
    const skippedReason = response.headers.get(GENERATION_SKIPPED_HEADER);
    const quotaHeader = response.headers.get(GEMINI_QUOTA_HEADER);
    let quotaKinds = [];
    if (status === 429) {
        if (localWindow && Array.isArray(error.quotaKinds)) {
            quotaKinds = QUOTA_KINDS.filter(kind => error.quotaKinds.includes(kind));
        } else if (quotaHeader) {
            const kinds = quotaHeader.split(',');
            quotaKinds = QUOTA_KINDS.filter(kind => kinds.includes(kind));
        } else {
            quotaKinds = classifyGeminiQuota(error);
        }
    }
    const inputTooLarge = skippedReason === INPUT_EXCEEDS_TPM || error?.type === INPUT_EXCEEDS_TPM;
    return {
        quotaKinds,
        inputTooLarge,
        generationSkipped: skippedReason !== null || localWindow || inputTooLarge || error?.type === LOCAL_GENERATION_SKIPPED,
    };
}

export function getGeminiRetryAt(response, error, now) {
    let retryAt = now;
    const header = response.headers.get('Retry-After');
    if (header) {
        const time = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
        if (Number.isFinite(time)) retryAt = Math.max(retryAt, time);
    }
    for (const detail of quotaDetails(error)) {
        if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
        const duration = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay);
        if (duration) retryAt = Math.max(retryAt, now + Math.ceil(Number(duration[1]) * 1000));
    }
    return retryAt;
}

export function parseMinuteLimits(raw) {
    function parseMap(value, key, parseEntry) {
        if (value === undefined || value === null) return {};
        if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${key} must be a map.`);
        return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, parseEntry(entry, `${key}.${name}`)]));
    }
    function parseLimits(value, key) {
        return parseMap(value, key, (limit, path) => {
            const field = path.slice(key.length + 1);
            if ((field !== 'rpm' && field !== 'tpm') || !Number.isSafeInteger(limit) || limit < 0) {
                throw new Error(`${path} must be rpm or tpm with a non-negative integer value.`);
            }
            return limit;
        });
    }

    return parseMap(raw, 'minute_limits', (value, key) => {
        switch (key) {
            case 'minute_limits.default': return parseLimits(value, key);
            case 'minute_limits.models': return parseMap(value, key, parseLimits);
            case 'minute_limits.keys':
                throw new Error('Set RPM and TPM under minute_limits.models or minute_limits.default.');
            default: throw new Error(`Unknown setting ${key}.`);
        }
    });
}

export function getGeminiMinuteLimits(config, model) {
    const limits = config?.minute_limits;
    const modelLimits = Object.hasOwn(limits?.models ?? {}, model) ? limits.models[model] : undefined;
    return {
        rpm: modelLimits?.rpm ?? limits?.default?.rpm ?? 0,
        tpm: modelLimits?.tpm ?? limits?.default?.tpm ?? 0,
    };
}
