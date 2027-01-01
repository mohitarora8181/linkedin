const test = require('node:test');
const assert = require('node:assert/strict');
const {
    deriveFormResponseUrl,
    encodeFormSubmission,
    parseGoogleFormSchema
} = require('./google-form-parser');

test('parses Google Form fields, required flags, options, and email collection from FB_PUBLIC_LOAD_DATA_', () => {
    const mockPayload = [
        null,
        [
            'Please apply below.',
            [
                [1, 'Full Name', 'Enter your legal name', 0, [[111111, null, 1]]],
                [2, 'Work Mode', null, 2, [[222222, [['Remote', null, null, null, 0], ['Hybrid', null, null, null, 0]], 1]]],
                [3, 'Skills', null, 4, [[333333, [['Node.js', null, null, null, 0], ['React', null, null, null, 0]], 0]]],
                [4, 'Resume File', null, 13, [[444444, null, 1]]]
            ],
            null, null, null, null, null, null,
            'Backend Engineer Application',
            null,
            [null, null, null, null, null, null, 1]
        ]
    ];
    const html = `<script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(mockPayload)};</script>`;
    const schema = parseGoogleFormSchema(html);

    assert.equal(schema.title, 'Backend Engineer Application');
    assert.equal(schema.description, 'Please apply below.');
    assert.equal(schema.collectsEmail, true);
    assert.equal(schema.hasFileUpload, true);
    assert.equal(schema.fields.length, 4);
    assert.deepEqual(schema.fields[0], {
        entryId: 'entry.111111',
        title: 'Full Name',
        description: 'Enter your legal name',
        type: 'short_text',
        required: true,
        options: []
    });
    assert.deepEqual(schema.fields[1].options, ['Remote', 'Hybrid']);
});

test('encodes form submission payload and matches case-insensitive option labels', () => {
    const fields = [
        { entryId: 'entry.111111', title: 'Full Name', type: 'short_text', required: true, options: [] },
        { entryId: 'entry.222222', title: 'Work Mode', type: 'radio', required: true, options: ['Remote', 'Hybrid'] },
        { entryId: 'entry.333333', title: 'Skills', type: 'checkbox', required: false, options: ['Node.js', 'React'] }
    ];

    const encoded = encodeFormSubmission({
        fields,
        answers: {
            'entry.111111': 'Mohit Arora',
            'entry.222222': 'remote',
            'entry.333333': ['node.js', 'React']
        },
        emailAddress: 'mohit@example.com',
        collectsEmail: true
    });

    assert.deepEqual(encoded.missingRequired, []);
    const params = new URLSearchParams(encoded.body);
    assert.equal(params.get('emailAddress'), 'mohit@example.com');
    assert.equal(params.get('entry.111111'), 'Mohit Arora');
    assert.equal(params.get('entry.222222'), 'Remote');
    assert.deepEqual(params.getAll('entry.333333'), ['Node.js', 'React']);
});

test('derives Google Form formResponse endpoint from viewform URL', () => {
    assert.equal(
        deriveFormResponseUrl('https://docs.google.com/forms/d/e/1FAIpQLScAbc/viewform?usp=sf_link'),
        'https://docs.google.com/forms/d/e/1FAIpQLScAbc/formResponse'
    );
});
