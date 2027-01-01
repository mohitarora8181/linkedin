const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFormAnswersJson, parseJsonFromText } = require('./json-parse');

test('parses clean JSON directly', () => {
    const parsed = parseJsonFromText('{"is_job_related":true,"subject":"Role","message":"Hello"}');
    assert.equal(parsed.is_job_related, true);
    assert.equal(parsed.subject, 'Role');
});

test('picks the final draft JSON when reasoning prose contains earlier braces', () => {
    const input = `Wait, let me check: {"note":"example","is_job_related":false} and then format cleanly:
\`\`\`json
{"is_job_related":true,"recruiter_emails":["hr@example.com"],"subject":"Java Developer","message":"Hi there,\\n\\nBody with {braces} inside.","reason":"Hiring post."}
\`\`\`
Hope this helps!`;

    const parsed = parseJsonFromText(input);
    assert.equal(parsed.is_job_related, true);
    assert.deepEqual(parsed.recruiter_emails, ['hr@example.com']);
    assert.equal(parsed.subject, 'Java Developer');
});

test('handles multiple JSON objects without code fences and selects the draft object', () => {
    const input = 'Example schema: {"foo":"bar"} Now actual output: {"is_job_related":true,"recruiter_emails":[],"subject":"Test","message":"Hello","reason":"Ok"} Done.';
    const parsed = parseJsonFromText(input);
    assert.equal(parsed.is_job_related, true);
    assert.equal(parsed.subject, 'Test');
});

test('strips <think> blocks and ignores non-JSON braces in prose', () => {
    const input = '<think>Consider {draft} fields</think> Note: {not json} {"is_job_related":false,"recruiter_emails":[],"subject":null,"message":null,"reason":"Update post."}';
    const parsed = parseJsonFromText(input);
    assert.equal(parsed.is_job_related, false);
    assert.equal(parsed.reason, 'Update post.');
});

test('rejects unrelated {email, source} candidate fragments copied from reasoning', () => {
    const input = 'Checking email candidates: {"email":"hr@example.com","source":"post body"} (response truncated before final JSON)';
    assert.throws(() => parseJsonFromText(input), /non-JSON/i);
});

test('throws a clear error when no valid JSON object exists', () => {
    assert.throws(() => parseJsonFromText('No JSON here at all'), /non-JSON/i);
});

test('parses Google Form answers JSON wrapped in answers or direct entry IDs', () => {
    const wrapped = parseFormAnswersJson('<think>ok</think>```json\n{"answers":{"entry.111111":"Mohit Arora","entry.222222":"Remote"}}\n```');
    assert.deepEqual(wrapped, {
        answers: {
            'entry.111111': 'Mohit Arora',
            'entry.222222': 'Remote'
        }
    });

    const direct = parseFormAnswersJson('{"entry.111111":"Mohit Arora"}');
    assert.deepEqual(direct, { 'entry.111111': 'Mohit Arora' });
});
