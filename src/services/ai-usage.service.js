const { getDatabase } = require('../config/database');
const { newId } = require('../utils/database');
const logger = require('../utils/logger');

function normalizeDays(rawDays) {
    const parsed = parseInt(String(rawDays ?? '30'), 10);
    if (!Number.isFinite(parsed) || parsed < 1) return 30;
    return Math.min(parsed, 365);
}

function toCount(value) {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
}

function emptyTotals() {
    return {
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0
    };
}

async function recordAiUsage({
    userId,
    itemId = null,
    configId = null,
    source = 'platform',
    provider,
    model,
    operation = 'draft_generation',
    usage = {}
}) {
    if (!userId || !provider || !model) return null;

    const promptTokens = toCount(usage.promptTokens);
    const completionTokens = toCount(usage.completionTokens);
    const totalTokens = toCount(usage.totalTokens) || (promptTokens + completionTokens);
    const id = newId();

    try {
        await getDatabase().execute(
            `INSERT INTO linkerin_ai_usage_logs
             (id, user_id, item_id, config_id, source, provider, model, operation,
              prompt_tokens, completion_tokens, total_tokens)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                id,
                userId,
                itemId || null,
                configId || null,
                source === 'byok' ? 'byok' : 'platform',
                String(provider).slice(0, 32),
                String(model).slice(0, 160),
                String(operation).slice(0, 64),
                promptTokens,
                completionTokens,
                totalTokens
            ]
        );
        return {
            id,
            promptTokens,
            completionTokens,
            totalTokens
        };
    } catch (error) {
        logger.warn('Failed to record AI usage log', {
            error: error?.message,
            userId,
            itemId,
            source,
            provider,
            model
        });
        return null;
    }
}

async function getUserAiUsageSummary({ userId, days = 30 }) {
    const periodDays = normalizeDays(days);
    const db = getDatabase();

    const [sourceRows] = await db.execute(
        `SELECT source,
                COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM linkerin_ai_usage_logs
         WHERE user_id = ?
           AND created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY)
         GROUP BY source`,
        [userId, periodDays]
    );

    const [todayRows] = await db.execute(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM linkerin_ai_usage_logs
         WHERE user_id = ?
           AND DATE(created_at) = CURRENT_DATE()`,
        [userId]
    );

    const [configRows] = await db.execute(
        `SELECT l.config_id,
                l.source,
                l.provider,
                l.model,
                c.label AS config_label,
                c.key_hint AS key_hint,
                COUNT(*) AS requests,
                COALESCE(SUM(l.prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(l.completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(l.total_tokens), 0) AS total_tokens
         FROM linkerin_ai_usage_logs l
         LEFT JOIN linkerin_user_ai_configs c ON c.id = l.config_id
         WHERE l.user_id = ?
           AND l.created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY)
         GROUP BY l.config_id, l.source, l.provider, l.model, c.label, c.key_hint
         ORDER BY total_tokens DESC, requests DESC`,
        [userId, periodDays]
    );

    const [recentRows] = await db.execute(
        `SELECT id, item_id, config_id, source, provider, model, operation,
                prompt_tokens, completion_tokens, total_tokens, created_at
         FROM linkerin_ai_usage_logs
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 20`,
        [userId]
    );

    const bySource = {
        platform: emptyTotals(),
        byok: emptyTotals()
    };
    const totals = emptyTotals();

    for (const row of sourceRows) {
        const key = row.source === 'byok' ? 'byok' : 'platform';
        const entry = {
            requests: toCount(row.requests),
            promptTokens: toCount(row.prompt_tokens),
            completionTokens: toCount(row.completion_tokens),
            totalTokens: toCount(row.total_tokens)
        };
        bySource[key] = entry;
        totals.requests += entry.requests;
        totals.promptTokens += entry.promptTokens;
        totals.completionTokens += entry.completionTokens;
        totals.totalTokens += entry.totalTokens;
    }

    const todayRow = todayRows[0] || {};
    const today = {
        requests: toCount(todayRow.requests),
        promptTokens: toCount(todayRow.prompt_tokens),
        completionTokens: toCount(todayRow.completion_tokens),
        totalTokens: toCount(todayRow.total_tokens)
    };

    const byConfig = configRows.map((row) => ({
        configId: row.config_id || null,
        label: row.source === 'platform'
            ? 'Platform Default'
            : (row.config_label || `${row.provider} (${row.model})`),
        keyHint: row.key_hint || null,
        source: row.source,
        provider: row.provider,
        model: row.model,
        requests: toCount(row.requests),
        promptTokens: toCount(row.prompt_tokens),
        completionTokens: toCount(row.completion_tokens),
        totalTokens: toCount(row.total_tokens)
    }));

    const recent = recentRows.map((row) => ({
        id: row.id,
        itemId: row.item_id || null,
        configId: row.config_id || null,
        source: row.source,
        provider: row.provider,
        model: row.model,
        operation: row.operation,
        promptTokens: toCount(row.prompt_tokens),
        completionTokens: toCount(row.completion_tokens),
        totalTokens: toCount(row.total_tokens),
        createdAt: row.created_at
    }));

    return {
        periodDays,
        totals,
        today,
        bySource,
        byConfig,
        recent
    };
}

module.exports = {
    getUserAiUsageSummary,
    normalizeDays,
    recordAiUsage
};
