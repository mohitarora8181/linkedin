const test = require('node:test');
const assert = require('node:assert/strict');
const {
    extractUrlsFromItemContent,
    findGoogleFormLinkInContent,
    isGoogleFormUrl,
    resolveGoogleFormUrlRecursively,
    unwrapLinkedInRedirect
} = require('./google-form-url');

test('detects Google Form URLs accurately', () => {
    assert.equal(isGoogleFormUrl('https://docs.google.com/forms/d/e/1FAIpQLScExample/viewform'), true);
    assert.equal(isGoogleFormUrl('https://forms.gle/abc123XYZ'), true);
    assert.equal(isGoogleFormUrl('https://example.com/forms/apply'), false);
    assert.equal(isGoogleFormUrl('https://docs.google.com/document/d/123'), false);
});

test('unwraps LinkedIn redir/redirect URLs without network calls', () => {
    const wrapped = 'https://www.linkedin.com/redir/redirect?url=https%3A%2F%2Fforms.gle%2Fxyz789&trk=public_post-text';
    assert.equal(unwrapLinkedInRedirect(wrapped), 'https://forms.gle/xyz789');
});

test('extracts candidate URLs from mentions, post content, and job description while ignoring profile links', () => {
    const urls = extractUrlsFromItemContent({
        content: 'Apply here: https://lnkd.in/abc123 or see https://www.linkedin.com/in/someone',
        mentions: [
            { url: 'https://www.linkedin.com/redir/redirect?url=https%3A%2F%2Flnkd.in%2Fdef456', content: 'Form' }
        ],
        description: 'Backup form: https://forms.gle/myForm1.'
    });

    assert.deepEqual(urls, [
        'https://www.linkedin.com/redir/redirect?url=https%3A%2F%2Flnkd.in%2Fdef456',
        'https://lnkd.in/abc123',
        'https://forms.gle/myForm1'
    ]);
});

test('recursively resolves lnkd.in interstitial and HTTP redirect chain to a Google Form', async () => {
    const mockFetch = async (url) => {
        if (url === 'https://lnkd.in/start') {
            return {
                ok: true,
                headers: new Map([['content-type', 'text/html; charset=utf-8']]),
                text: async () =>
                    '<html><a data-tracking-control-name="external_url_click" href="https://short.example/mid">Continue</a></html>'
            };
        }
        if (url === 'https://short.example/mid') {
            return {
                ok: false,
                headers: new Map([['location', 'https://docs.google.com/forms/d/e/12345/viewform']])
            };
        }
        throw new Error(`Unexpected fetch: ${url}`);
    };

    const resolved = await resolveGoogleFormUrlRecursively('https://lnkd.in/start', { fetchImpl: mockFetch });
    assert.equal(resolved, 'https://docs.google.com/forms/d/e/12345/viewform');

    const found = await findGoogleFormLinkInContent(
        { content: 'Fill this form: https://lnkd.in/start' },
        { fetchImpl: mockFetch }
    );
    assert.equal(found, 'https://docs.google.com/forms/d/e/12345/viewform');
});

test('returns null when destination is not a Google Form or points to private host', async () => {
    const mockFetch = async () => ({
        ok: false,
        headers: new Map([['location', 'https://company.example/careers']])
    });

    assert.equal(
        await resolveGoogleFormUrlRecursively('https://lnkd.in/careers', { fetchImpl: mockFetch }),
        null
    );
    assert.equal(
        await resolveGoogleFormUrlRecursively('http://127.0.0.1:8080/forms', { fetchImpl: mockFetch }),
        null
    );
});
