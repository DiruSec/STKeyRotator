import fs from 'node:fs/promises';
import path from 'node:path';

const HOUR_MS = 3600 * 1000;
const USAGE_FILE = path.resolve(process.cwd(), 'data', 'st-key-rotator-usage.json');

export const info = {
    id: 'st-key-rotator',
    name: 'ST Key Rotator Shared Usage',
    description: 'Cross-user shared API key/model daily quota usage store (resets daily at 16:00 GMT+8).',
};

function getQuotaCycleKey(nowMs = Date.now()) {
    const shifted = new Date(nowMs - 8 * HOUR_MS);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function syncCycle(store, nowMs = Date.now()) {
    const cycleKey = getQuotaCycleKey(nowMs);
    if (!store || typeof store !== 'object' || store.cycleKey !== cycleKey) {
        return { cycleKey, counts: {} };
    }
    if (!store.counts || typeof store.counts !== 'object') {
        store.counts = {};
    }
    return store;
}

// Simple in-process mutex to serialize read-modify-write across concurrent users
let writeQueue = Promise.resolve();
function withLock(fn) {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.catch(() => {});
    return next;
}

async function readStoreFromDisk(nowMs = Date.now()) {
    try {
        const raw = await fs.readFile(USAGE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return syncCycle(parsed, nowMs);
    } catch {
        return { cycleKey: getQuotaCycleKey(nowMs), counts: {} };
    }
}

async function writeStoreToDisk(store) {
    await fs.mkdir(path.dirname(USAGE_FILE), { recursive: true });
    const tmpFile = `${USAGE_FILE}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(tmpFile, USAGE_FILE);
}

/**
 * @param {import('express').Router} router
 */
export async function init(router) {
    router.get('/usage', async (_req, res) => {
        try {
            const store = await withLock(async () => {
                const current = await readStoreFromDisk();
                return current;
            });
            res.json(store);
        } catch (err) {
            console.error('[st-key-rotator plugin] GET /usage error:', err);
            res.status(500).json({ error: 'Failed to read usage store' });
        }
    });

    router.post('/usage/increment', async (req, res) => {
        try {
            const { apiKey, modelKey, nowMs } = req.body || {};
            if (!apiKey || typeof apiKey !== 'string') {
                return res.status(400).json({ error: 'Missing apiKey' });
            }
            const bucket = (typeof modelKey === 'string' && modelKey) ? modelKey : '__default_model__';
            const ts = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

            const updated = await withLock(async () => {
                const store = await readStoreFromDisk(ts);
                if (!store.counts[apiKey]) {
                    store.counts[apiKey] = {};
                }
                store.counts[apiKey][bucket] = (store.counts[apiKey][bucket] || 0) + 1;
                await writeStoreToDisk(store);
                return store;
            });

            res.json(updated);
        } catch (err) {
            console.error('[st-key-rotator plugin] POST /usage/increment error:', err);
            res.status(500).json({ error: 'Failed to increment usage store' });
        }
    });

    router.post('/usage/reset', async (_req, res) => {
        try {
            const resetStore = await withLock(async () => {
                const store = { cycleKey: getQuotaCycleKey(), counts: {} };
                await writeStoreToDisk(store);
                return store;
            });
            res.json(resetStore);
        } catch (err) {
            console.error('[st-key-rotator plugin] POST /usage/reset error:', err);
            res.status(500).json({ error: 'Failed to reset usage store' });
        }
    });
}

export async function exit() {
    await writeQueue;
}
