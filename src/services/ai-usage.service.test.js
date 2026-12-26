const test = require('node:test');
const assert = require('node:assert/strict');
const { extractTextFromPayload, normalizeUsage } = require('./ai-provider.service');

test('normalizes token usage across OpenAI/Groq, Gemini, Anthropic, OpenRouter, and custom wrappers', () => {
    assert.deepEqual(
        normalizeUsage('groq', { usage: { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 } }),
        { promptTokens: 420, completionTokens: 180, totalTokens: 600 }
    );

    assert.deepEqual(
        normalizeUsage('openai', { usage: { prompt_tokens: 100, completion_tokens: 50 } }),
        { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    );

    assert.deepEqual(
        normalizeUsage('openrouter', { usage: { input_tokens: 110, output_tokens: 40 } }),
        { promptTokens: 110, completionTokens: 40, totalTokens: 150 }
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

test('extracts text across OpenRouter array parts, thinking tags, Gemini thought parts, Anthropic blocks, and Responses API', () => {
    // OpenRouter multimodal content array
    assert.equal(
        extractTextFromPayload('openrouter', {
            choices: [{
                message: {
                    content: [
                        { type: 'text', text: '<think>reasoning</think>{"is_job_related":true}' }
                    ]
                }
            }]
        }),
        '{"is_job_related":true}'
    );

    // OpenRouter reasoning fallback when content is empty
    assert.equal(
        extractTextFromPayload('openrouter', {
            choices: [{
                message: {
                    content: '',
                    reasoning: '{"is_job_related":false}'
                }
            }]
        }),
        '{"is_job_related":false}'
    );

    // Gemini 2.5 skipping thought parts
    assert.equal(
        extractTextFromPayload('gemini', {
            candidates: [{
                content: {
                    parts: [
                        { thought: true, text: 'internal thoughts' },
                        { text: '{"is_job_related":true}' }
                    ]
                }
            }]
        }),
        '{"is_job_related":true}'
    );

    // Anthropic skipping thinking blocks
    assert.equal(
        extractTextFromPayload('anthropic', {
            content: [
                { type: 'thinking', thinking: 'hmm' },
                { type: 'text', text: '{"is_job_related":true}' }
            ]
        }),
        '{"is_job_related":true}'
    );

    // OpenAI Responses API shape
    assert.equal(
        extractTextFromPayload('custom', {
            output: [{
                content: [{ type: 'output_text', text: '{"is_job_related":true}' }]
            }]
        }),
        '{"is_job_related":true}'
    );
});
