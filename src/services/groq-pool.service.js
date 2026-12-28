const { createHash } = require('crypto');
const { groqApiKeys } = require('../config/env');
const { getRedisClient } = require('../config/redis');
const { HttpError } = require('../utils/http-error');
const logger = require('../utils/logger');

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const REDIS_KEY_PREFIX = 'linkerin:groq:key:';
const inMemoryStats = new Map();

function redisKeyFor(keyFingerprint) {
    return `${REDIS_KEY_PREFIX}${keyFingerprint}`;
}

function parseGroqKeys(...values) {
    const seen = new Set();
    const keys = [];
    for (const raw of values) {
        const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
        for (const item of list) {
            const trimmed = String(item || '').trim();
            if (trimmed && !seen.has(trimmed)) {
                seen.add(trimmed);
                keys.push(trimmed);
            }
        }
    }
    return keys;
}

function fingerprintKey(apiKey) {
    return createHash('sha256').update(String(apiKey)).digest('hex');
}

function maskKeyHint(apiKey) {
    const trimmed = String(apiKey || '').trim();
    if (trimmed.length <= 8) return '****';
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function buildKeyEntries(keys) {
    return parseGroqKeys(keys).map((apiKey, index) => ({
        apiKey,
        accountIndex: index,
        keyFingerprint: fingerprintKey(apiKey),
        keyHint: maskKeyHint(apiKey)
    }));
}

function pickLeastUsedKey(entries, statsByFingerprint = new Map(), nowMs = Date.now()) {
    if (!entries.length) return null;

    const enriched = entries.map((entry) => {
        const stat = statsByFingerprint.get(entry.keyFingerprint) || {};
        const cooldownMs = stat.cooldownUntil ? Number(new Date(stat.cooldownUntil).getTime()) : 0;
        const isCoolingDown = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
        const lastUsedMs = stat.lastUsedAt ? Number(new Date(stat.lastUsedAt).getTime()) : 0;
        return {
            ...entry,
            requestCount: Number(stat.requestCount || 0),
            lastUsedMs: Number.isFinite(lastUsedMs) ? lastUsedMs : 0,
            cooldownMs: Number.isFinite(cooldownMs) ? cooldownMs : 0,
            isCoolingDown
        };
    });

    const healthy = enriched.filter((entry) => !entry.isCoolingDown);
    const pool = healthy.length > 0 ? healthy : enriched;

    pool.sort((a, b) => {
        if (healthy.length === 0 && a.cooldownMs !== b.cooldownMs) {
            return a.cooldownMs - b.cooldownMs;
        }
        if (a.requestCount !== b.requestCount) {
            return a.requestCount - b.requestCount;
        }
        if (a.lastUsedMs !== b.lastUsedMs) {
            return a.lastUsedMs - b.lastUsedMs;
        }
        return a.accountIndex - b.accountIndex;
    });

    return {
        apiKey: pool[0].apiKey,
        accountIndex: pool[0].accountIndex,
        keyFingerprint: pool[0].keyFingerprint,
        keyHint: pool[0].keyHint,
        totalAccounts: entries.length,
        requestCount: pool[0].requestCount
    };
}

function bumpInMemoryCount(keyFingerprint) {
    const prev = inMemoryStats.get(keyFingerprint) || {
        requestCount: 0,
        successCount: 0,
        errorCount: 0,
        lastUsedAt: null,
        cooldownUntil: null,
        lastErrorAt: null
    };
    inMemoryStats.set(keyFingerprint, {
        ...prev,
        requestCount: prev.requestCount + 1,
        lastUsedAt: new Date().toISOString()
    });
}

async function readRedisStatsMap(redis, entries) {
    const map = new Map();
    const results = await Promise.all(
        entries.map((entry) => redis.hGetAll(redisKeyFor(entry.keyFingerprint)))
    );
    entries.forEach((entry, index) => {
        const hash = results[index] || {};
        map.set(entry.keyFingerprint, {
            requestCount: Number(hash.request_count || 0),
            successCount: Number(hash.success_count || 0),
            errorCount: Number(hash.error_count || 0),
            lastUsedAt: hash.last_used_at || null,
            cooldownUntil: hash.cooldown_until || null,
            lastErrorAt: hash.last_error_at || null
        });
    });
    return map;
}

async function selectNextGroqKey(keysOverride) {
    const entries = buildKeyEntries(keysOverride ?? groqApiKeys);
    if (entries.length === 0) {
        throw new HttpError(500, 'GROQ_API_KEYS (or GROQ_API_KEY) is not configured.');
    }

    try {
        const redis = await getRedisClient();
        if (!redis) {
            const chosen = pickLeastUsedKey(entries, inMemoryStats);
            bumpInMemoryCount(chosen.keyFingerprint);
            logger.info('Selected Groq account key from in-memory pool', {
                accountIndex: chosen.accountIndex,
                totalAccounts: chosen.totalAccounts,
                keyHint: chosen.keyHint,
                previousRequests: chosen.requestCount
            });
            return { ...chosen, requestCount: chosen.requestCount + 1 };
        }

        const statsByFingerprint = await readRedisStatsMap(redis, entries);
        const chosen = pickLeastUsedKey(entries, statsByFingerprint);
        const redisKey = redisKeyFor(chosen.keyFingerprint);
        const nowIso = new Date().toISOString();

        const nextCount = await redis.hIncrBy(redisKey, 'request_count', 1);
        await redis.hSet(redisKey, {
            key_hint: chosen.keyHint,
            account_index: String(chosen.accountIndex),
            last_used_at: nowIso
        });

        bumpInMemoryCount(chosen.keyFingerprint);

        logger.info('Selected Groq account key from Redis pool', {
            accountIndex: chosen.accountIndex,
            totalAccounts: chosen.totalAccounts,
            keyHint: chosen.keyHint,
            requestCount: nextCount
        });

        return {
            ...chosen,
            requestCount: Number(nextCount)
        };
    } catch (error) {
        logger.warn('Falling back to in-memory Groq key load balancing', {
            error: error?.message,
            totalAccounts: entries.length
        });
        const chosen = pickLeastUsedKey(entries, inMemoryStats);
        bumpInMemoryCount(chosen.keyFingerprint);
        return {
            ...chosen,
            requestCount: chosen.requestCount + 1
        };
    }
}

async function recordGroqKeyOutcome({
    keyFingerprint,
    success,
    status = null,
    errorMessage = null,
    cooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS
}) {
    if (!keyFingerprint) return;

    const isRateLimit = Number(status) === 429 || /rate limit|too many requests|429/i.test(String(errorMessage || ''));
    const nowIso = new Date().toISOString();
    const nextCooldownIso = isRateLimit ? new Date(Date.now() + cooldownMs).toISOString() : null;

    const prev = inMemoryStats.get(keyFingerprint) || {
        requestCount: 0,
        successCount: 0,
        errorCount: 0,
        lastUsedAt: null,
        cooldownUntil: null,
        lastErrorAt: null
    };
    inMemoryStats.set(keyFingerprint, {
        ...prev,
        successCount: prev.successCount + (success ? 1 : 0),
        errorCount: prev.errorCount + (success ? 0 : 1),
        cooldownUntil: isRateLimit ? nextCooldownIso : (success ? null : prev.cooldownUntil),
        lastErrorAt: success ? prev.lastErrorAt : nowIso
    });

    try {
        const redis = await getRedisClient();
        if (!redis) return;

        const redisKey = redisKeyFor(keyFingerprint);
        if (success) {
            await redis.hIncrBy(redisKey, 'success_count', 1);
            await redis.hDel(redisKey, 'cooldown_until');
        } else {
            await redis.hIncrBy(redisKey, 'error_count', 1);
            const fields = {
                last_error_at: nowIso,
                last_error_message: String(errorMessage || 'Groq request failed').slice(0, 500)
            };
            if (nextCooldownIso) {
                fields.cooldown_until = nextCooldownIso;
            }
            await redis.hSet(redisKey, fields);
        }
    } catch (error) {
        logger.warn('Failed to update Groq key pool outcome in Redis', {
            error: error?.message,
            keyFingerprint: keyFingerprint.slice(0, 8)
        });
    }
}

async function getGroqPoolStats() {
    const entries = buildKeyEntries(groqApiKeys);
    if (entries.length === 0) {
        return { totalAccounts: 0, store: 'none', accounts: [] };
    }

    let store = 'memory';
    let statsMap = inMemoryStats;

    try {
        const redis = await getRedisClient();
        if (redis) {
            statsMap = await readRedisStatsMap(redis, entries);
            store = 'redis';
        }
    } catch (error) {
        logger.warn('Failed to read Groq key stats from Redis; using in-memory stats', {
            error: error?.message
        });
    }

    return {
        totalAccounts: entries.length,
        store,
        accounts: entries.map((entry) => {
            const stat = statsMap.get(entry.keyFingerprint) || {};
            return {
                accountIndex: entry.accountIndex,
                keyHint: entry.keyHint,
                requestCount: Number(stat.requestCount || 0),
                successCount: Number(stat.successCount || 0),
                errorCount: Number(stat.errorCount || 0),
                cooldownUntil: stat.cooldownUntil || null,
                lastUsedAt: stat.lastUsedAt || null,
                lastErrorAt: stat.lastErrorAt || null
            };
        })
    };
}

module.exports = {
    buildKeyEntries,
    getGroqPoolStats,
    parseGroqKeys,
    pickLeastUsedKey,
    recordGroqKeyOutcome,
    selectNextGroqKey
};
