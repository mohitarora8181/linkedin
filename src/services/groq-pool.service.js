const { createHash } = require('crypto');
const { groqApiKeys } = require('../config/env');
const { getDatabase } = require('../config/database');
const { HttpError } = require('../utils/http-error');
const logger = require('../utils/logger');

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const inMemoryStats = new Map();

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
        const cooldownMs = stat.cooldownUntil ? new Date(stat.cooldownUntil).getTime() : 0;
        const isCoolingDown = Number.isFinite(cooldownMs) && cooldownMs > nowMs;
        const lastUsedMs = stat.lastUsedAt ? new Date(stat.lastUsedAt).getTime() : 0;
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
    const prev = inMemoryStats.get(keyFingerprint) || { requestCount: 0, lastUsedAt: null, cooldownUntil: null };
    inMemoryStats.set(keyFingerprint, {
        ...prev,
        requestCount: prev.requestCount + 1,
        lastUsedAt: new Date().toISOString()
    });
}

async function selectNextGroqKey(keysOverride) {
    const entries = buildKeyEntries(keysOverride ?? groqApiKeys);
    if (entries.length === 0) {
        throw new HttpError(500, 'GROQ_API_KEYS (or GROQ_API_KEY) is not configured.');
    }

    // Fast path when only one key is configured (still records counts safely in DB).
    const fingerprints = entries.map((entry) => entry.keyFingerprint);

    try {
        const db = getDatabase();
        for (const entry of entries) {
            await db.execute(
                `INSERT IGNORE INTO linkerin_groq_key_stats
                 (key_fingerprint, key_hint, account_index)
                 VALUES (?, ?, ?)`,
                [entry.keyFingerprint, entry.keyHint, entry.accountIndex]
            );
        }

        const placeholders = fingerprints.map(() => '?').join(', ');
        const [rows] = await db.execute(
            `SELECT key_fingerprint, request_count, last_used_at, cooldown_until
             FROM linkerin_groq_key_stats
             WHERE key_fingerprint IN (${placeholders})`,
            fingerprints
        );

        const statsByFingerprint = new Map(
            rows.map((row) => [
                row.key_fingerprint,
                {
                    requestCount: Number(row.request_count || 0),
                    lastUsedAt: row.last_used_at,
                    cooldownUntil: row.cooldown_until
                }
            ])
        );

        const chosen = pickLeastUsedKey(entries, statsByFingerprint);

        await db.execute(
            `UPDATE linkerin_groq_key_stats
             SET request_count = request_count + 1,
                 account_index = ?,
                 key_hint = ?,
                 last_used_at = CURRENT_TIMESTAMP(3),
                 updated_at = CURRENT_TIMESTAMP(3)
             WHERE key_fingerprint = ?`,
            [chosen.accountIndex, chosen.keyHint, chosen.keyFingerprint]
        );

        bumpInMemoryCount(chosen.keyFingerprint);

        logger.info('Selected Groq account key from pool', {
            accountIndex: chosen.accountIndex,
            totalAccounts: chosen.totalAccounts,
            keyHint: chosen.keyHint,
            previousRequests: chosen.requestCount
        });

        return {
            ...chosen,
            requestCount: chosen.requestCount + 1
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
    const nextCooldown = isRateLimit ? new Date(Date.now() + cooldownMs) : null;

    const prev = inMemoryStats.get(keyFingerprint) || { requestCount: 0, lastUsedAt: null, cooldownUntil: null };
    if (isRateLimit) {
        inMemoryStats.set(keyFingerprint, { ...prev, cooldownUntil: nextCooldown.toISOString() });
    } else if (success && prev.cooldownUntil) {
        inMemoryStats.set(keyFingerprint, { ...prev, cooldownUntil: null });
    }

    try {
        const db = getDatabase();
        if (success) {
            await db.execute(
                `UPDATE linkerin_groq_key_stats
                 SET success_count = success_count + 1,
                     cooldown_until = NULL,
                     updated_at = CURRENT_TIMESTAMP(3)
                 WHERE key_fingerprint = ?`,
                [keyFingerprint]
            );
        } else {
            await db.execute(
                `UPDATE linkerin_groq_key_stats
                 SET error_count = error_count + 1,
                     last_error_at = CURRENT_TIMESTAMP(3),
                     last_error_message = ?,
                     cooldown_until = COALESCE(?, cooldown_until),
                     updated_at = CURRENT_TIMESTAMP(3)
                 WHERE key_fingerprint = ?`,
                [String(errorMessage || 'Groq request failed').slice(0, 500), nextCooldown, keyFingerprint]
            );
        }
    } catch (error) {
        logger.warn('Failed to update Groq key pool outcome', {
            error: error?.message,
            keyFingerprint: keyFingerprint.slice(0, 8)
        });
    }
}

async function getGroqPoolStats() {
    const entries = buildKeyEntries(groqApiKeys);
    if (entries.length === 0) {
        return { totalAccounts: 0, accounts: [] };
    }

    const fingerprints = entries.map((entry) => entry.keyFingerprint);
    const placeholders = fingerprints.map(() => '?').join(', ');
    const [rows] = await getDatabase().execute(
        `SELECT key_fingerprint, key_hint, account_index, request_count, success_count, error_count,
                cooldown_until, last_used_at, last_error_at
         FROM linkerin_groq_key_stats
         WHERE key_fingerprint IN (${placeholders})
         ORDER BY account_index ASC`,
        fingerprints
    );

    return {
        totalAccounts: entries.length,
        accounts: rows.map((row) => ({
            accountIndex: Number(row.account_index),
            keyHint: row.key_hint,
            requestCount: Number(row.request_count || 0),
            successCount: Number(row.success_count || 0),
            errorCount: Number(row.error_count || 0),
            cooldownUntil: row.cooldown_until || null,
            lastUsedAt: row.last_used_at || null,
            lastErrorAt: row.last_error_at || null
        }))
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
