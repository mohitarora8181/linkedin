const { HttpError } = require('../utils/http-error');

const SUPPORTED_PROVIDERS = [
    {
        id: 'groq',
        name: 'Groq',
        defaultBaseUrl: 'https://api.groq.com/openai/v1',
        requiresBaseUrl: false,
        suggestedModels: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']
    },
    {
        id: 'openai',
        name: 'OpenAI',
        defaultBaseUrl: 'https://api.openai.com/v1',
        requiresBaseUrl: false,
        suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini']
    },
    {
        id: 'gemini',
        name: 'Google Gemini',
        defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        requiresBaseUrl: false,
        suggestedModels: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.1-flash-lite']
    },
    {
        id: 'anthropic',
        name: 'Anthropic Claude',
        defaultBaseUrl: 'https://api.anthropic.com/v1',
        requiresBaseUrl: false,
        suggestedModels: ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest']
    },
    {
        id: 'openrouter',
        name: 'OpenRouter',
        defaultBaseUrl: 'https://openrouter.ai/api/v1',
        requiresBaseUrl: false,
        suggestedModels: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'google/gemini-2.0-flash-001']
    },
    {
        id: 'custom',
        name: 'Custom (OpenAI-compatible)',
        defaultBaseUrl: null,
        requiresBaseUrl: true,
        suggestedModels: []
    }
];

const PROVIDER_MAP = new Map(SUPPORTED_PROVIDERS.map((entry) => [entry.id, entry]));

function isPrivateOrLocalHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    if (host === '0.0.0.0' || host === '::1' || host === '[::1]') return true;
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
    const match172 = host.match(/^172\.(\d+)\./);
    if (match172 && Number(match172[1]) >= 16 && Number(match172[1]) <= 31) return true;
    return false;
}

function normalizeBaseUrl(rawBaseUrl, provider) {
    const providerInfo = PROVIDER_MAP.get(provider);
    if (!providerInfo) {
        throw new HttpError(400, `Unsupported AI provider: ${provider}`);
    }

    const trimmed = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '';
    if (!trimmed) {
        if (providerInfo.requiresBaseUrl) {
            throw new HttpError(400, 'A valid HTTPS baseUrl is required for custom providers.');
        }
        return null;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new HttpError(400, 'baseUrl must be a valid URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new HttpError(400, 'baseUrl must use HTTPS so API keys are transmitted securely.');
    }
    if (parsed.username || parsed.password) {
        throw new HttpError(400, 'baseUrl must not include embedded credentials.');
    }
    if (isPrivateOrLocalHost(parsed.hostname)) {
        throw new HttpError(400, 'baseUrl must point to a public HTTPS host.');
    }

    return parsed.toString().replace(/\/+$/, '');
}

function toNonNegativeInt(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return Math.round(parsed);
}

function normalizeUsage(provider, payload) {
    if (provider === 'gemini') {
        const meta = payload?.usageMetadata || {};
        const promptTokens = toNonNegativeInt(meta.promptTokenCount);
        const completionTokens = toNonNegativeInt(meta.candidatesTokenCount);
        const totalTokens = toNonNegativeInt(meta.totalTokenCount) || (promptTokens + completionTokens);
        return { promptTokens, completionTokens, totalTokens };
    }

    if (provider === 'anthropic') {
        const usage = payload?.usage || {};
        const promptTokens = toNonNegativeInt(usage.input_tokens);
        const completionTokens = toNonNegativeInt(usage.output_tokens);
        return {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens
        };
    }

    const usage = payload?.usage || {};
    const promptTokens = toNonNegativeInt(usage.prompt_tokens);
    const completionTokens = toNonNegativeInt(usage.completion_tokens);
    const totalTokens = toNonNegativeInt(usage.total_tokens) || (promptTokens + completionTokens);
    return { promptTokens, completionTokens, totalTokens };
}

async function callOpenAiCompatible({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens = 900,
    temperature = 0.1,
    reasoningEffort,
    reasoningFormat,
    providerLabel
}) {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const body = {
        model,
        max_completion_tokens: maxTokens,
        temperature,
        messages: [{ role: 'user', content: prompt }]
    };

    if (providerLabel === 'groq') {
        if (reasoningEffort) body.reasoning_effort = reasoningEffort;
        if (reasoningFormat) body.reasoning_format = reasoningFormat;
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new HttpError(502, payload?.error?.message || `${providerLabel} mail generation failed.`, {
            provider: providerLabel,
            model,
            status: response.status,
            failedGeneration: payload?.error?.failed_generation
        });
    }

    const text = payload?.choices?.[0]?.message?.content;
    if (!text) {
        throw new HttpError(502, `${providerLabel} returned empty content.`, { provider: providerLabel, model });
    }
    return { text, usage: normalizeUsage(providerLabel, payload) };
}

async function callGemini({ apiKey, baseUrl, model, prompt, maxTokens = 900, temperature = 0.1 }) {
    const root = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const endpoint = `${root}/models/${encodeURIComponent(model)}:generateContent`;

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
                responseMimeType: 'application/json',
                maxOutputTokens: maxTokens,
                temperature
            }
        })
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new HttpError(502, payload?.error?.message || 'Gemini mail generation failed.', {
            provider: 'gemini',
            model,
            status: response.status
        });
    }

    const text = payload?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text)
        .filter(Boolean)
        .join('\n');
    if (!text) {
        throw new HttpError(502, 'Gemini returned empty content.', { provider: 'gemini', model });
    }
    return { text, usage: normalizeUsage('gemini', payload) };
}

async function callAnthropic({ apiKey, baseUrl, model, prompt, maxTokens = 900, temperature = 0.1 }) {
    const root = (baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const endpoint = `${root}/messages`;

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            temperature,
            messages: [{ role: 'user', content: prompt }]
        })
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new HttpError(502, payload?.error?.message || 'Anthropic mail generation failed.', {
            provider: 'anthropic',
            model,
            status: response.status
        });
    }

    const text = payload?.content
        ?.filter((block) => block?.type === 'text' && block.text)
        .map((block) => block.text)
        .join('\n');
    if (!text) {
        throw new HttpError(502, 'Anthropic returned empty content.', { provider: 'anthropic', model });
    }
    return { text, usage: normalizeUsage('anthropic', payload) };
}

async function generateAiCompletionWithUsage({ config, prompt, maxTokens = 900, temperature = 0.1, reasoningEffort, reasoningFormat }) {
    if (!config?.apiKey) {
        throw new HttpError(500, `API key is not configured for provider ${config?.provider || 'unknown'}.`);
    }

    const providerInfo = PROVIDER_MAP.get(config.provider);
    if (!providerInfo) {
        throw new HttpError(400, `Unsupported AI provider: ${config.provider}`);
    }

    const resolvedBaseUrl = config.baseUrl || providerInfo.defaultBaseUrl;

    if (config.provider === 'gemini') {
        return callGemini({
            apiKey: config.apiKey,
            baseUrl: resolvedBaseUrl,
            model: config.model,
            prompt,
            maxTokens,
            temperature
        });
    }

    if (config.provider === 'anthropic') {
        return callAnthropic({
            apiKey: config.apiKey,
            baseUrl: resolvedBaseUrl,
            model: config.model,
            prompt,
            maxTokens,
            temperature
        });
    }

    return callOpenAiCompatible({
        apiKey: config.apiKey,
        baseUrl: resolvedBaseUrl,
        model: config.model,
        prompt,
        maxTokens,
        temperature,
        reasoningEffort,
        reasoningFormat,
        providerLabel: config.provider
    });
}

async function generateAiCompletion(options) {
    const result = await generateAiCompletionWithUsage(options);
    return result.text;
}

module.exports = {
    PROVIDER_MAP,
    SUPPORTED_PROVIDERS,
    generateAiCompletion,
    generateAiCompletionWithUsage,
    normalizeBaseUrl,
    normalizeUsage
};
