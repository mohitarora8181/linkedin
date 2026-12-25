const test = require('node:test');
const assert = require('node:assert/strict');
const {
    BYOK_CONSENT_POLICY,
    buildKeyHint,
    createUserAiConfig,
    fingerprintApiKey,
    sanitizeConfigRow
} = require('./ai-config.service');
const { normalizeBaseUrl } = require('./ai-provider.service');

test('masks API keys safely and never leaks raw key material', () => {
    assert.equal(buildKeyHint('gsk_1234567890abcdef'), 'gsk_...cdef');
    assert.equal(buildKeyHint('short'), '****');

    const sanitized = sanitizeConfigRow({
        id: 'cfg-1',
        label: 'My Groq Key',
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        base_url: null,
        encrypted_api_key: 'iv.tag.ciphertext',
        key_hint: 'gsk_...cdef',
        key_fingerprint: 'abc123',
        is_default: 1,
        consent_accepted: 1,
        consent_version: 'v1',
        consent_accepted_at: '2026-12-25T10:00:00.000Z',
        created_at: '2026-12-25T10:00:00.000Z',
        updated_at: '2026-12-25T10:00:00.000Z'
    });

    assert.equal(sanitized.encrypted_api_key, undefined);
    assert.equal(sanitized.key_fingerprint, undefined);
    assert.equal(sanitized.keyHint, 'gsk_...cdef');
    assert.equal(sanitized.isDefault, true);
    assert.equal(sanitized.consentAccepted, true);
});

test('produces deterministic SHA-256 fingerprint for deduplication', () => {
    const first = fingerprintApiKey('sk-test-key-123456');
    const second = fingerprintApiKey('sk-test-key-123456');
    const other = fingerprintApiKey('sk-test-key-999999');

    assert.equal(first, second);
    assert.notEqual(first, other);
    assert.equal(first.length, 64);
});

test('validates baseUrl strictly to require public HTTPS for custom providers', () => {
    assert.equal(normalizeBaseUrl('', 'groq'), null);
    assert.equal(normalizeBaseUrl('https://api.together.xyz/v1/', 'custom'), 'https://api.together.xyz/v1');

    assert.throws(() => normalizeBaseUrl('', 'custom'), /baseUrl is required/i);
    assert.throws(() => normalizeBaseUrl('http://api.example.com/v1', 'custom'), /HTTPS/i);
    assert.throws(() => normalizeBaseUrl('https://localhost:8080/v1', 'custom'), /public HTTPS host/i);
    assert.throws(() => normalizeBaseUrl('https://127.0.0.1/v1', 'custom'), /public HTTPS host/i);
    assert.throws(() => normalizeBaseUrl('https://169.254.169.254/latest', 'custom'), /public HTTPS host/i);
});

test('requires explicit BYOK consent acceptance before saving a key', async () => {
    assert.equal(BYOK_CONSENT_POLICY.version, 'v1');
    assert.ok(BYOK_CONSENT_POLICY.terms.length >= 4);

    await assert.rejects(
        () => createUserAiConfig({
            userId: 'user-1',
            provider: 'groq',
            model: 'llama-3.3-70b-versatile',
            apiKey: 'gsk_1234567890abcdef',
            consentAccepted: false
        }),
        /accept the BYOK consent/i
    );
});
