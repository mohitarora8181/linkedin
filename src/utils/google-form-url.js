const DEFAULT_MAX_HOPS = 4;
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_CANDIDATE_URLS = 10;

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

function cleanExtractedUrl(raw) {
    return String(raw || '')
        .trim()
        .replace(/[),.;!?]+$/, '');
}

function parseHttpUrl(raw) {
    const cleaned = cleanExtractedUrl(raw);
    if (!cleaned) return null;
    try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed;
    } catch {
        return null;
    }
}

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

function isGoogleFormUrl(rawUrl) {
    const parsed = parseHttpUrl(rawUrl);
    if (!parsed) return false;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (host === 'forms.gle' && path.length > 1) {
        return true;
    }
    if ((host === 'docs.google.com' || host === 'www.docs.google.com') && path.startsWith('/forms/')) {
        return true;
    }
    return false;
}

function unwrapLinkedInRedirect(rawUrl) {
    const parsed = parseHttpUrl(rawUrl);
    if (!parsed) return null;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if ((host === 'linkedin.com' || host.endsWith('.linkedin.com')) && (path.startsWith('/redir/redirect') || path.startsWith('/safety/go'))) {
        const target = parsed.searchParams.get('url') || parsed.searchParams.get('u');
        if (target) {
            return parseHttpUrl(target)?.toString() || null;
        }
    }
    return null;
}

function shouldIgnoreCandidateUrl(rawUrl) {
    const parsed = parseHttpUrl(rawUrl);
    if (!parsed) return true;
    if (isGoogleFormUrl(parsed.toString())) return false;
    if (unwrapLinkedInRedirect(parsed.toString())) return false;

    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (host === 'static.licdn.com' || host === 'media.licdn.com') return true;
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
        // Ignore profile/company/post/job links — only keep LinkedIn redirectors.
        if (
            path.startsWith('/in/')
            || path.startsWith('/company/')
            || path.startsWith('/jobs/')
            || path.startsWith('/posts/')
            || path.startsWith('/feed/')
            || path.startsWith('/pulse/')
        ) {
            return true;
        }
    }
    return false;
}

function extractUrlsFromText(text) {
    const matches = String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
    return matches.map(cleanExtractedUrl).filter(Boolean);
}

function extractUrlsFromItemContent(content) {
    if (!content || typeof content !== 'object') return [];

    const seen = new Set();
    const results = [];

    function add(rawUrl) {
        const parsed = parseHttpUrl(rawUrl);
        if (!parsed) return;
        const normalized = parsed.toString();
        if (seen.has(normalized) || shouldIgnoreCandidateUrl(normalized)) return;
        seen.add(normalized);
        results.push(normalized);
    }

    // Check explicit mentions (often contain LinkedIn /redir/redirect?url=... or lnkd.in hrefs)
    if (Array.isArray(content.mentions)) {
        for (const mention of content.mentions) {
            if (mention?.url) add(mention.url);
            if (mention?.content) {
                for (const url of extractUrlsFromText(mention.content)) add(url);
            }
        }
    }

    // Scan post body and job description text
    for (const url of extractUrlsFromText(content.content)) add(url);
    for (const url of extractUrlsFromText(content.description)) add(url);

    return results;
}

function decodeHtmlEntities(value) {
    return String(value || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

function extractDestinationFromHtml(html, baseUrl) {
    const source = String(html || '');
    if (!source) return null;

    // 1. LinkedIn lnkd.in interstitial anchor
    const lnkdAnchor = source.match(/<a[^>]+data-tracking-control-name=["']external_url_click["'][^>]+href=["']([^"']+)["']/i)
        || source.match(/<a[^>]+href=["']([^"']+)["'][^>]+data-tracking-control-name=["']external_url_click["']/i);
    if (lnkdAnchor?.[1]) {
        const decoded = decodeHtmlEntities(lnkdAnchor[1]);
        try {
            return new URL(decoded, baseUrl).toString();
        } catch {
            // Continue to fallbacks.
        }
    }

    // 2. Meta refresh redirect
    const metaRefresh = source.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"';\s]+)/i);
    if (metaRefresh?.[1]) {
        const decoded = decodeHtmlEntities(metaRefresh[1]);
        try {
            return new URL(decoded, baseUrl).toString();
        } catch {
            // Continue to fallbacks.
        }
    }

    // 3. Direct Google Form link embedded inside an interstitial page
    const embeddedForm = source.match(/https?:\/\/(?:docs\.google\.com\/forms\/[^\s"'<>]+|forms\.gle\/[^\s"'<>]+)/i);
    if (embeddedForm?.[0]) {
        return cleanExtractedUrl(decodeHtmlEntities(embeddedForm[0]));
    }

    return null;
}

async function resolveGoogleFormUrlRecursively(
    startUrl,
    {
        fetchImpl = fetch,
        maxHops = DEFAULT_MAX_HOPS,
        timeoutMs = DEFAULT_TIMEOUT_MS
    } = {}
) {
    const visited = new Set();
    let current = parseHttpUrl(startUrl)?.toString() || null;

    for (let hop = 0; hop <= maxHops && current; hop += 1) {
        if (visited.has(current)) return null;
        visited.add(current);

        if (isGoogleFormUrl(current)) {
            return current;
        }

        const unwrapped = unwrapLinkedInRedirect(current);
        if (unwrapped) {
            current = unwrapped;
            continue;
        }

        const parsed = parseHttpUrl(current);
        if (!parsed || isPrivateOrLocalHost(parsed.hostname)) {
            return null;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response;
        try {
            response = await fetchImpl(current, {
                method: 'GET',
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    'User-Agent': USER_AGENT,
                    Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'
                }
            });
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }

        const location = response?.headers?.get?.('location');
        if (location) {
            try {
                current = new URL(location, current).toString();
                continue;
            } catch {
                return null;
            }
        }

        const contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase();
        if (response?.ok && (!contentType || contentType.includes('text/html'))) {
            const html = await response.text().catch(() => '');
            const nextFromHtml = extractDestinationFromHtml(html, current);
            if (nextFromHtml && !visited.has(nextFromHtml)) {
                current = nextFromHtml;
                continue;
            }
        }

        return null;
    }

    return current && isGoogleFormUrl(current) ? current : null;
}

async function findGoogleFormLinkInContent(content, options = {}) {
    const candidates = extractUrlsFromItemContent(content);
    if (candidates.length === 0) return null;

    // Fast path: check direct Google Form URLs and unwrapped LinkedIn redirects first.
    for (const candidate of candidates) {
        if (isGoogleFormUrl(candidate)) return candidate;
        const unwrapped = unwrapLinkedInRedirect(candidate);
        if (unwrapped && isGoogleFormUrl(unwrapped)) return unwrapped;
    }

    // Recursively follow short/redirect URLs in parallel (e.g. lnkd.in, bit.ly, etc.).
    const limited = candidates.slice(0, MAX_CANDIDATE_URLS);
    const settled = await Promise.allSettled(
        limited.map((candidate) => resolveGoogleFormUrlRecursively(candidate, options))
    );
    for (const outcome of settled) {
        if (outcome.status === 'fulfilled' && outcome.value) {
            return outcome.value;
        }
    }

    return null;
}

module.exports = {
    extractDestinationFromHtml,
    extractUrlsFromItemContent,
    findGoogleFormLinkInContent,
    isGoogleFormUrl,
    resolveGoogleFormUrlRecursively,
    unwrapLinkedInRedirect
};
