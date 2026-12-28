const { createHash } = require('crypto');
const { groqModel } = require('../config/env');
const { getDatabase } = require('../config/database');
const { newId } = require('../utils/database');
const { HttpError } = require('../utils/http-error');
const { decryptSecret, encryptSecret } = require('../utils/secret');
const { PROVIDER_MAP, SUPPORTED_PROVIDERS, normalizeBaseUrl } = require('./ai-provider.service');
const { selectNextGroqKey } = require('./groq-pool.service');

const BYOK_CONSENT_VERSION = 'v1';

const BYOK_CONSENT_POLICY = {
    version: BYOK_CONSENT_VERSION,
    title: 'Bring Your Own API Key (BYOK) — Consent & Terms',
    summary: 'Your API key is encrypted at rest and used strictly for generating AI drafts inside your own account.',
    securityModel: {
        encryption: 'AES-256-GCM authenticated encryption at rest',
        deduplicationHash: 'SHA-256 fingerprint (one-way hash used only to prevent duplicate entries)',
        display: 'Only a masked hint (e.g. sk-...ab12) is ever returned to the frontend; raw keys are never logged or sent back.'
    },
    terms: [
        'Your API key is encrypted before storage using AES-256-GCM and decrypted only in memory when running an AI draft job for your own account.',
        'We store a one-way SHA-256 fingerprint solely to detect duplicate keys within your account; raw keys are never exposed in API responses or logs.',
        'Your key and provider credits are used exclusively for your own drafts and never shared with other users or platform-wide tasks.',
        'You remain responsible for usage charges, rate limits, and compliance with your chosen AI provider terms.',
        'You can add multiple models/keys, switch your default model, switch back to the platform default, or permanently delete any stored key at any time.',
        'If you have not added a key or have no BYOK config selected as default, the platform default AI service is used automatically.'
    ]
};

function fingerprintApiKey(apiKey) {
    return createHash('sha256').update(String(apiKey)).digest('hex');
}

function buildKeyHint(apiKey) {
    const trimmed = String(apiKey || '').trim();
    if (trimmed.length <= 8) return '****';
    const prefix = trimmed.slice(0, 4);
    const suffix = trimmed.slice(-4);
    return `${prefix}...${suffix}`;
}

function parseJsonColumn(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

function normalizeGenerationParams(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new HttpError(400, 'generationParams must be an object.');
    }

    const normalized = {};

    if (raw.temperature !== undefined && raw.temperature !== null && raw.temperature !== '') {
        const value = Number(raw.temperature);
        if (!Number.isFinite(value) || value < 0 || value > 2) {
            throw new HttpError(400, 'temperature must be a number between 0 and 2.');
        }
        normalized.temperature = Math.round(value * 100) / 100;
    }

    if (raw.topP !== undefined && raw.topP !== null && raw.topP !== '') {
        const value = Number(raw.topP);
        if (!Number.isFinite(value) || value < 0 || value > 1) {
            throw new HttpError(400, 'topP must be a number between 0 and 1.');
        }
        normalized.topP = Math.round(value * 100) / 100;
    }

    if (raw.topK !== undefined && raw.topK !== null && raw.topK !== '') {
        const value = Number(raw.topK);
        if (!Number.isInteger(value) || value < 1 || value > 500) {
            throw new HttpError(400, 'topK must be an integer between 1 and 500.');
        }
        normalized.topK = value;
    }

    if (raw.maxTokens !== undefined && raw.maxTokens !== null && raw.maxTokens !== '') {
        const value = Number(raw.maxTokens);
        if (!Number.isInteger(value) || value < 100 || value > 16384) {
            throw new HttpError(400, 'maxTokens must be an integer between 100 and 16384.');
        }
        normalized.maxTokens = value;
    }

    if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
        const value = String(raw.reasoningEffort).trim().toLowerCase();
        if (!['low', 'medium', 'high'].includes(value)) {
            throw new HttpError(400, 'reasoningEffort must be one of: low, medium, high.');
        }
        normalized.reasoningEffort = value;
    }

    if (raw.responseFormat !== undefined && raw.responseFormat !== null && raw.responseFormat !== '') {
        const value = String(raw.responseFormat).trim().toLowerCase();
        if (!['auto', 'json_object', 'text'].includes(value)) {
            throw new HttpError(400, 'responseFormat must be one of: auto, json_object, text.');
        }
        normalized.responseFormat = value;
    }

    return Object.keys(normalized).length > 0 ? normalized : null;
}

function sanitizeConfigRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        label: row.label,
        provider: row.provider,
        model: row.model,
        baseUrl: row.base_url || null,
        keyHint: row.key_hint,
        isDefault: Boolean(row.is_default),
        generationParams: parseJsonColumn(row.generation_params),
        consentAccepted: Boolean(row.consent_accepted),
        consentVersion: row.consent_version,
        consentAcceptedAt: row.consent_accepted_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function validateProviderAndModel({ provider, model }) {
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    if (!PROVIDER_MAP.has(normalizedProvider)) {
        throw new HttpError(400, `Unsupported provider. Choose one of: ${SUPPORTED_PROVIDERS.map((p) => p.id).join(', ')}.`);
    }

    const normalizedModel = String(model || '').trim();
    if (!normalizedModel || normalizedModel.length > 160) {
        throw new HttpError(400, 'A valid model name (1-160 characters) is required.');
    }

    return { provider: normalizedProvider, model: normalizedModel };
}

function validateApiKey(apiKey) {
    const trimmed = String(apiKey || '').trim();
    if (!trimmed || trimmed.length < 8) {
        throw new HttpError(400, 'A valid API key is required.');
    }
    if (trimmed.length > 512) {
        throw new HttpError(400, 'API key is too long.');
    }
    return trimmed;
}

function validateLabel(label, fallbackProvider, fallbackModel) {
    const trimmed = typeof label === 'string' && label.trim()
        ? label.trim()
        : `${fallbackProvider} (${fallbackModel})`;
    return trimmed.slice(0, 120);
}

async function listUserAiConfigs({ userId }) {
    const [rows] = await getDatabase().execute(
        `SELECT id, user_id, label, provider, model, base_url, key_hint, is_default,
                generation_params, consent_accepted, consent_version, consent_accepted_at,
                created_at, updated_at
         FROM linkerin_user_ai_configs
         WHERE user_id = ?
         ORDER BY is_default DESC, updated_at DESC, created_at DESC`,
        [userId]
    );

    const configs = rows.map(sanitizeConfigRow);
    const defaultConfig = configs.find((config) => config.isDefault) || null;

    return {
        configs,
        defaultConfigId: defaultConfig?.id || null,
        activeSource: defaultConfig ? 'byok' : 'platform',
        platformDefault: {
            provider: 'groq',
            model: groqModel
        }
    };
}

async function createUserAiConfig({
    userId,
    label,
    provider,
    model,
    apiKey,
    baseUrl,
    generationParams,
    setAsDefault = true,
    consentAccepted
}) {
    if (consentAccepted !== true) {
        throw new HttpError(400, 'You must accept the BYOK consent and terms policy before saving an API key.');
    }

    const validated = validateProviderAndModel({ provider, model });
    const cleanedKey = validateApiKey(apiKey);
    const normalizedBaseUrl = normalizeBaseUrl(baseUrl, validated.provider);
    const normalizedParams = normalizeGenerationParams(generationParams);
    const configLabel = validateLabel(label, validated.provider, validated.model);
    const encryptedApiKey = encryptSecret(cleanedKey);
    const keyHint = buildKeyHint(cleanedKey);
    const keyFingerprint = fingerprintApiKey(cleanedKey);

    const db = getDatabase();
    const [existingRows] = await db.execute(
        'SELECT COUNT(*) AS count FROM linkerin_user_ai_configs WHERE user_id = ?',
        [userId]
    );
    const isFirstConfig = Number(existingRows[0]?.count || 0) === 0;
    const shouldBeDefault = isFirstConfig || Boolean(setAsDefault);

    const id = newId();
    try {
        if (shouldBeDefault) {
            await db.execute(
                'UPDATE linkerin_user_ai_configs SET is_default = FALSE WHERE user_id = ? AND is_default = TRUE',
                [userId]
            );
        }

        await db.execute(
            `INSERT INTO linkerin_user_ai_configs
             (id, user_id, label, provider, model, base_url, encrypted_api_key, key_hint, key_fingerprint,
              is_default, generation_params, consent_accepted, consent_version, consent_accepted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, CURRENT_TIMESTAMP(3))`,
            [
                id,
                userId,
                configLabel,
                validated.provider,
                validated.model,
                normalizedBaseUrl,
                encryptedApiKey,
                keyHint,
                keyFingerprint,
                shouldBeDefault,
                normalizedParams ? JSON.stringify(normalizedParams) : null,
                BYOK_CONSENT_VERSION
            ]
        );
    } catch (error) {
        if (error?.code === 'ER_DUP_ENTRY') {
            throw new HttpError(409, 'This provider, model, and API key combination is already saved.');
        }
        throw error;
    }

    const [createdRows] = await db.execute(
        `SELECT id, label, provider, model, base_url, key_hint, is_default, generation_params,
                consent_accepted, consent_version, consent_accepted_at, created_at, updated_at
         FROM linkerin_user_ai_configs
         WHERE id = ? AND user_id = ?`,
        [id, userId]
    );
    return sanitizeConfigRow(createdRows[0]);
}

async function updateUserAiConfig({ userId, configId, label, model, baseUrl, apiKey, generationParams, isDefault }) {
    const db = getDatabase();
    const [existingRows] = await db.execute(
        'SELECT * FROM linkerin_user_ai_configs WHERE id = ? AND user_id = ?',
        [configId, userId]
    );
    const existing = existingRows[0];
    if (!existing) {
        throw new HttpError(404, 'AI configuration not found.');
    }

    const nextModel = model !== undefined
        ? validateProviderAndModel({ provider: existing.provider, model }).model
        : existing.model;
    const nextLabel = label !== undefined
        ? validateLabel(label, existing.provider, nextModel)
        : existing.label;
    const nextBaseUrl = baseUrl !== undefined
        ? normalizeBaseUrl(baseUrl, existing.provider)
        : existing.base_url;

    const updates = [
        'label = ?',
        'model = ?',
        'base_url = ?'
    ];
    const params = [nextLabel, nextModel, nextBaseUrl];

    if (generationParams !== undefined) {
        const normalizedParams = normalizeGenerationParams(generationParams);
        updates.push('generation_params = ?');
        params.push(normalizedParams ? JSON.stringify(normalizedParams) : null);
    }

    if (apiKey !== undefined && String(apiKey).trim() !== '') {
        const cleanedKey = validateApiKey(apiKey);
        updates.push('encrypted_api_key = ?', 'key_hint = ?', 'key_fingerprint = ?');
        params.push(encryptSecret(cleanedKey), buildKeyHint(cleanedKey), fingerprintApiKey(cleanedKey));
    }

    if (isDefault === true) {
        await db.execute(
            'UPDATE linkerin_user_ai_configs SET is_default = FALSE WHERE user_id = ? AND is_default = TRUE',
            [userId]
        );
        updates.push('is_default = TRUE');
    } else if (isDefault === false) {
        updates.push('is_default = FALSE');
    }

    try {
        await db.execute(
            `UPDATE linkerin_user_ai_configs
             SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP(3)
             WHERE id = ? AND user_id = ?`,
            [...params, configId, userId]
        );
    } catch (error) {
        if (error?.code === 'ER_DUP_ENTRY') {
            throw new HttpError(409, 'Another configuration with the same provider, model, and API key already exists.');
        }
        throw error;
    }

    const [updatedRows] = await db.execute(
        `SELECT id, label, provider, model, base_url, key_hint, is_default, generation_params,
                consent_accepted, consent_version, consent_accepted_at, created_at, updated_at
         FROM linkerin_user_ai_configs
         WHERE id = ? AND user_id = ?`,
        [configId, userId]
    );
    return sanitizeConfigRow(updatedRows[0]);
}

async function setDefaultUserAiConfig({ userId, configId }) {
    const db = getDatabase();
    const [existingRows] = await db.execute(
        'SELECT id FROM linkerin_user_ai_configs WHERE id = ? AND user_id = ?',
        [configId, userId]
    );
    if (!existingRows[0]) {
        throw new HttpError(404, 'AI configuration not found.');
    }

    await db.execute(
        'UPDATE linkerin_user_ai_configs SET is_default = FALSE WHERE user_id = ? AND is_default = TRUE',
        [userId]
    );
    await db.execute(
        'UPDATE linkerin_user_ai_configs SET is_default = TRUE, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND user_id = ?',
        [configId, userId]
    );

    return listUserAiConfigs({ userId });
}

async function usePlatformDefaultAiConfig({ userId }) {
    await getDatabase().execute(
        'UPDATE linkerin_user_ai_configs SET is_default = FALSE WHERE user_id = ? AND is_default = TRUE',
        [userId]
    );
    return listUserAiConfigs({ userId });
}

async function deleteUserAiConfig({ userId, configId }) {
    const [result] = await getDatabase().execute(
        'DELETE FROM linkerin_user_ai_configs WHERE id = ? AND user_id = ?',
        [configId, userId]
    );
    if (result.affectedRows === 0) {
        throw new HttpError(404, 'AI configuration not found.');
    }
    return listUserAiConfigs({ userId });
}

async function resolvePlatformDefaultConfig() {
    const selected = await selectNextGroqKey();
    return {
        source: 'platform',
        configId: null,
        label: `Platform Default (#${selected.accountIndex + 1}/${selected.totalAccounts})`,
        provider: 'groq',
        model: groqModel,
        baseUrl: null,
        apiKey: selected.apiKey,
        keyFingerprint: selected.keyFingerprint,
        accountIndex: selected.accountIndex,
        totalAccounts: selected.totalAccounts
    };
}

async function resolveAiConfigForUser({ userId }) {
    if (!userId) {
        return resolvePlatformDefaultConfig();
    }

    const [rows] = await getDatabase().execute(
        `SELECT id, label, provider, model, base_url, encrypted_api_key, generation_params
         FROM linkerin_user_ai_configs
         WHERE user_id = ? AND is_default = TRUE
         ORDER BY updated_at DESC
         LIMIT 1`,
        [userId]
    );

    const row = rows[0];
    if (!row) {
        return resolvePlatformDefaultConfig();
    }

    let decryptedKey;
    try {
        decryptedKey = decryptSecret(row.encrypted_api_key);
    } catch {
        throw new HttpError(500, 'Stored BYOK API key could not be decrypted. Please re-add or update your API key.');
    }

    return {
        source: 'byok',
        configId: row.id,
        label: row.label,
        provider: row.provider,
        model: row.model,
        baseUrl: row.base_url || null,
        generationParams: parseJsonColumn(row.generation_params),
        apiKey: decryptedKey
    };
}

module.exports = {
    BYOK_CONSENT_POLICY,
    BYOK_CONSENT_VERSION,
    buildKeyHint,
    createUserAiConfig,
    deleteUserAiConfig,
    fingerprintApiKey,
    listUserAiConfigs,
    normalizeGenerationParams,
    resolveAiConfigForUser,
    sanitizeConfigRow,
    setDefaultUserAiConfig,
    updateUserAiConfig,
    usePlatformDefaultAiConfig
};
