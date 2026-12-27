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

function stripThinkingTags(text) {
    return String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
}

function extractTextFromContentField(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === 'string') return part;
                if (part?.type === 'text' && typeof part.text === 'string') return part.text;
                if (typeof part?.text === 'string' && !part?.type) return part.text;
                if (typeof part?.content === 'string') return part.content;
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    if (content && typeof content === 'object') {
        return JSON.stringify(content);
    }
    return '';
}

function extractTextFromPayload(provider, payload) {
    if (!payload || typeof payload !== 'object') return '';

    if (provider === 'gemini') {
        const parts = payload?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
            const nonThought = parts
                .filter((part) => !part?.thought && typeof part?.text === 'string')
                .map((part) => part.text)
                .join('\n');
            if (nonThought.trim()) return stripThinkingTags(nonThought);
            const anyText = parts
                .filter((part) => typeof part?.text === 'string')
                .map((part) => part.text)
                .join('\n');
            if (anyText.trim()) return stripThinkingTags(anyText);
        }
    }

    if (provider === 'anthropic') {
        const text = Array.isArray(payload?.content)
            ? payload.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n')
            : '';
        if (text.trim()) return stripThinkingTags(text);
    }

    // Standard OpenAI / Groq / OpenRouter / Custom chat completion shape
    const choice = payload?.choices?.[0];
    if (choice) {
        const fromMessage = extractTextFromContentField(choice?.message?.content);
        if (fromMessage.trim()) return stripThinkingTags(fromMessage);

        if (typeof choice?.text === 'string' && choice.text.trim()) {
            return stripThinkingTags(choice.text);
        }

        const reasoningFallback = choice?.message?.reasoning || choice?.message?.reasoning_content;
        if (typeof reasoningFallback === 'string' && reasoningFallback.trim()) {
            return stripThinkingTags(reasoningFallback);
        }
    }

    // OpenAI Responses API shape
    if (typeof payload?.output_text === 'string' && payload.output_text.trim()) {
        return stripThinkingTags(payload.output_text);
    }
    if (Array.isArray(payload?.output)) {
        const fromOutput = payload.output
            .flatMap((entry) => Array.isArray(entry?.content) ? entry.content : [])
            .filter((part) => (part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n');
        if (fromOutput.trim()) return stripThinkingTags(fromOutput);
    }

    // Proxied Anthropic / Gemini shapes returned by custom wrappers
    if (Array.isArray(payload?.content)) {
        const fromBlocks = payload.content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('\n');
        if (fromBlocks.trim()) return stripThinkingTags(fromBlocks);
    }
    if (Array.isArray(payload?.candidates?.[0]?.content?.parts)) {
        const fromParts = payload.candidates[0].content.parts
            .filter((part) => !part?.thought && typeof part?.text === 'string')
            .map((part) => part.text)
            .join('\n');
        if (fromParts.trim()) return stripThinkingTags(fromParts);
    }

    return '';
}

function normalizeUsage(provider, payload) {
    if (provider === 'gemini' || payload?.usageMetadata) {
        const meta = payload?.usageMetadata || {};
        const promptTokens = toNonNegativeInt(meta.promptTokenCount);
        const completionTokens = toNonNegativeInt(meta.candidatesTokenCount);
        const totalTokens = toNonNegativeInt(meta.totalTokenCount) || (promptTokens + completionTokens);
        return { promptTokens, completionTokens, totalTokens };
    }

    const usage = payload?.usage || {};
    const promptTokens = toNonNegativeInt(usage.prompt_tokens ?? usage.input_tokens);
    const completionTokens = toNonNegativeInt(usage.completion_tokens ?? usage.output_tokens);
    const totalTokens = toNonNegativeInt(usage.total_tokens) || (promptTokens + completionTokens);
    return { promptTokens, completionTokens, totalTokens };
}

function isOpenAiReasoningModel(model) {
    return /^(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i.test(String(model || '').trim());
}

async function callOpenAiCompatible({
    apiKey,
    baseUrl,
    model,
    prompt,
    maxTokens = 900,
    temperature = 0.1,
    topP,
    topK,
    reasoningEffort,
    reasoningFormat,
    responseFormat,
    providerLabel
}) {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const body = {
        model,
        messages: [{ role: 'user', content: prompt }]
    };

    // OpenRouter and many OpenAI-compatible wrappers expect `max_tokens`.
    // Groq and OpenAI reasoning models use `max_completion_tokens`.
    if (providerLabel === 'groq' || providerLabel === 'openai') {
        body.max_completion_tokens = maxTokens;
    } else {
        body.max_tokens = maxTokens;
    }

    if (!(providerLabel === 'openai' && isOpenAiReasoningModel(model))) {
        if (temperature !== undefined && temperature !== null) {
            body.temperature = temperature;
        }
        if (topP !== undefined && topP !== null) {
            body.top_p = topP;
        }
    }

    if ((providerLabel === 'openrouter' || providerLabel === 'custom') && topK !== undefined && topK !== null) {
        body.top_k = topK;
    }

    if (
        responseFormat === 'json_object'
        || (providerLabel === 'openrouter' && responseFormat === 'auto' && /^openrouter\/free$/i.test(String(model || '').trim()))
    ) {
        body.response_format = { type: 'json_object' };
    }

    if (providerLabel === 'groq') {
        if (reasoningEffort) body.reasoning_effort = reasoningEffort;
        if (reasoningFormat) body.reasoning_format = reasoningFormat;
    } else if (providerLabel === 'openai' && isOpenAiReasoningModel(model) && reasoningEffort) {
        body.reasoning_effort = reasoningEffort;
    } else if (providerLabel === 'openrouter') {
        // Ask OpenRouter to keep reasoning brief and excluded from content
        // so reasoning models don't exhaust max_tokens before emitting JSON.
        body.reasoning = {
            effort: reasoningEffort || 'low',
            exclude: true
        };
    }

    const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
    };
    if (providerLabel === 'openrouter') {
        headers['HTTP-Referer'] = (process.env.PUBLIC_WEB_URL || 'https://linkerin.toopsy.app').replace(/\/+$/, '');
        headers['X-Title'] = 'LinkerIn';
    }

    async function sendRequest(requestBody) {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody)
        });
        const data = await res.json().catch(() => null);
        return { res, data };
    }

    let { res: response, data: payload } = await sendRequest(body);

    // Some wrappers (including OpenRouter) can return an error object even with HTTP 200.
    if (!response.ok || payload?.error) {
        const providerName = payload?.error?.metadata?.provider_name || null;
        const rawUpstream = payload?.error?.metadata?.raw || null;
        const baseMessage = payload?.error?.message || payload?.message || `${providerLabel} mail generation failed.`;
        const upstreamDetail = typeof rawUpstream === 'string' && rawUpstream.trim()
            ? rawUpstream.trim().slice(0, 300)
            : null;
        const errorMessage = upstreamDetail && /provider returned error/i.test(baseMessage)
            ? `${baseMessage}${providerName ? ` (${providerName})` : ''}: ${upstreamDetail}`
            : baseMessage;

        throw new HttpError(502, errorMessage, {
            provider: providerLabel,
            providerName,
            model,
            status: payload?.error?.code || response.status,
            rawError: upstreamDetail,
            failedGeneration: payload?.error?.failed_generation
        });
    }

    let choice = payload?.choices?.[0];
    let messageContent = extractTextFromContentField(choice?.message?.content);

    // If a reasoning model hit max_tokens before emitting any content on OpenRouter,
    // retry once with a larger budget and minimal/disabled reasoning effort.
    if (
        providerLabel === 'openrouter'
        && !messageContent.trim()
        && choice?.finish_reason === 'length'
    ) {
        const retryMaxTokens = Math.min(Math.max(maxTokens * 2, 4096), 8192);
        const retryBody = {
            ...body,
            max_tokens: retryMaxTokens,
            reasoning: {
                enabled: false,
                exclude: true
            }
        };
        const retry = await sendRequest(retryBody);
        if (retry.res.ok && !retry.data?.error) {
            response = retry.res;
            payload = retry.data;
            choice = payload?.choices?.[0];
            messageContent = extractTextFromContentField(choice?.message?.content);
        }
    }

    const hasReasoningOnly = !messageContent.trim()
        && Boolean(choice?.message?.reasoning || choice?.message?.reasoning_content);

    const reasoningTokens = toNonNegativeInt(payload?.usage?.completion_tokens_details?.reasoning_tokens);

    if ((hasReasoningOnly || !messageContent.trim()) && choice?.finish_reason === 'length') {
        throw new HttpError(
            502,
            `${providerLabel} hit maxTokens (${maxTokens}) while reasoning before producing the final JSON. Increase Max Tokens in Advanced model settings or choose a non-reasoning model.`,
            {
                provider: providerLabel,
                model,
                finishReason: choice.finish_reason,
                maxTokens,
                reasoningTokens
            }
        );
    }

    const text = extractTextFromPayload(providerLabel, payload);
    if (!text) {
        throw new HttpError(502, `${providerLabel} returned empty content.`, {
            provider: providerLabel,
            model,
            finishReason: choice?.finish_reason || null,
            reasoningTokens
        });
    }
    return { text, usage: normalizeUsage(providerLabel, payload) };
}

async function callGemini({ apiKey, baseUrl, model, prompt, maxTokens = 900, temperature = 0.1, topP, topK, responseFormat }) {
    const root = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const endpoint = `${root}/models/${encodeURIComponent(model)}:generateContent`;

    const generationConfig = {
        maxOutputTokens: maxTokens
    };
    if (responseFormat !== 'text') {
        generationConfig.responseMimeType = 'application/json';
    }
    if (temperature !== undefined && temperature !== null) {
        generationConfig.temperature = temperature;
    }
    if (topP !== undefined && topP !== null) {
        generationConfig.topP = topP;
    }
    if (topK !== undefined && topK !== null) {
        generationConfig.topK = topK;
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig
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

    const text = extractTextFromPayload('gemini', payload);
    if (!text) {
        throw new HttpError(502, 'Gemini returned empty content.', { provider: 'gemini', model });
    }
    return { text, usage: normalizeUsage('gemini', payload) };
}

async function callAnthropic({ apiKey, baseUrl, model, prompt, maxTokens = 900, temperature = 0.1, topP, topK }) {
    const root = (baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const endpoint = `${root}/messages`;

    const body = {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }]
    };
    if (temperature !== undefined && temperature !== null) {
        body.temperature = temperature;
    }
    if (topP !== undefined && topP !== null) {
        body.top_p = topP;
    }
    if (topK !== undefined && topK !== null) {
        body.top_k = topK;
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new HttpError(502, payload?.error?.message || 'Anthropic mail generation failed.', {
            provider: 'anthropic',
            model,
            status: response.status
        });
    }

    const text = extractTextFromPayload('anthropic', payload);
    if (!text) {
        throw new HttpError(502, 'Anthropic returned empty content.', { provider: 'anthropic', model });
    }
    return { text, usage: normalizeUsage('anthropic', payload) };
}

async function generateAiCompletionWithUsage({
    config,
    prompt,
    maxTokens = 900,
    temperature = 0.1,
    topP,
    topK,
    reasoningEffort,
    reasoningFormat,
    responseFormat = 'auto'
}) {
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
            temperature,
            topP,
            topK,
            responseFormat
        });
    }

    if (config.provider === 'anthropic') {
        return callAnthropic({
            apiKey: config.apiKey,
            baseUrl: resolvedBaseUrl,
            model: config.model,
            prompt,
            maxTokens,
            temperature,
            topP,
            topK
        });
    }

    return callOpenAiCompatible({
        apiKey: config.apiKey,
        baseUrl: resolvedBaseUrl,
        model: config.model,
        prompt,
        maxTokens,
        temperature,
        topP,
        topK,
        reasoningEffort,
        reasoningFormat,
        responseFormat,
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
    extractTextFromPayload,
    generateAiCompletion,
    generateAiCompletionWithUsage,
    normalizeBaseUrl,
    normalizeUsage,
    stripThinkingTags
};
