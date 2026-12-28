const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDraftRepairPrompt, validateDraftResponse } = require('./draft-validator');

test('accepts a complete structured draft response', () => {
    const result = validateDraftResponse({
        is_job_related: true,
        recruiter_emails: ['hr@example.com'],
        subject: 'Application for Backend Developer — Mohit Arora',
        email_parts: {
            salutation: 'Hi Team,',
            intro: 'I saw your hiring post.',
            paragraphs: ['I have hands-on Node.js experience.'],
            closing: 'Happy to connect for a quick call.',
            references: ['Resume: https://linkerin.toopsy.app/user/public/123'],
            signature: {
                signoff: 'Best regards,',
                name: 'Mohit Arora',
                designation: 'SDE I',
                contact: 'mohit@example.com'
            }
        },
        reason: 'Direct hiring post with email.'
    }, { itemType: 'post' });

    assert.equal(result.valid, true);
    assert.deepEqual(result.missingKeys, []);
});

test('flags missing subject, email_parts subkeys, recruiter_emails, and reason', () => {
    const result = validateDraftResponse({
        is_job_related: true,
        email_parts: {
            salutation: 'Hi,',
            intro: 'Hello',
            paragraphs: [],
            signature: { signoff: 'Best regards,' }
        }
    }, { itemType: 'post' });

    assert.equal(result.valid, false);
    assert.deepEqual(result.missingKeys, [
        'recruiter_emails',
        'reason',
        'subject',
        'email_parts.paragraphs',
        'email_parts.closing',
        'email_parts.references',
        'email_parts.signature.name'
    ]);
});

test('accepts non-job post when required classification fields are present', () => {
    const result = validateDraftResponse({
        is_job_related: false,
        recruiter_emails: [],
        subject: null,
        message: null,
        reason: 'Personal milestone post unrelated to hiring.'
    }, { itemType: 'post' });

    assert.equal(result.valid, true);
    assert.deepEqual(result.missingKeys, []);
});

test('builds targeted repair prompt naming every missing key', () => {
    const repairPrompt = buildDraftRepairPrompt({
        originalPrompt: 'ORIGINAL PROMPT',
        previousResponseText: '{"is_job_related":true}',
        missingKeys: ['subject', 'email_parts.intro', 'recruiter_emails']
    });

    assert.match(repairPrompt, /ORIGINAL PROMPT/);
    assert.match(repairPrompt, /subject, email_parts\.intro, recruiter_emails/);
    assert.match(repairPrompt, /Please correct and send the FULL valid JSON response only/);
});
