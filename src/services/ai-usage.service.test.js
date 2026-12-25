const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUsage } = require('./ai-provider.service');

test('normalizes token usage across OpenAI/Groq, Gemini, and Anthropic payloads', () => {
    assert.deepEqual(
        normalizeUsage('groq', { usage: { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 } }),
        { promptTokens: 420, completionTokens: 180, totalTokens: 600 }
    );

    assert.deepEqual(
        normalizeUsage('openai', { usage: { prompt_tokens: 100, completion_tokens: 50 } }),
        { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    );

    assert.deepEqual(
        normalizeUsage('gemini', { usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 120, totalTokenCount: 420 } }),
        { promptTokens: 300, completionTokens: 120, totalTokens: 420 }
    );

    assert.deepEqual(
        normalizeUsage('anthropic', { usage: { input_tokens: 250, output_tokens: 90 } }),
        { promptTokens: 250, completionTokens: 90, totalTokens: 340 }
    );

    assert.deepEqual(
        normalizeUsage('groq', {}),
        { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    );
});
