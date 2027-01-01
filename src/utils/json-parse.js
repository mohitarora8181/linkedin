function extractBalancedJsonObjects(text) {
    const candidates = [];
    const source = String(text || '');

    for (let start = 0; start < source.length; start += 1) {
        if (source[start] !== '{') continue;

        let depth = 0;
        let inString = false;
        let escaped = false;

        for (let end = start; end < source.length; end += 1) {
            const ch = source[end];

            if (escaped) {
                escaped = false;
                continue;
            }

            if (inString) {
                if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }

            if (ch === '"') {
                inString = true;
                continue;
            }

            if (ch === '{') {
                depth += 1;
            } else if (ch === '}') {
                depth -= 1;
                if (depth === 0) {
                    candidates.push(source.slice(start, end + 1));
                    start = end;
                    break;
                }
            }
        }
    }

    return candidates;
}

const EXPECTED_DRAFT_KEYS = [
    'is_job_related',
    'isJobRelated',
    'job_related',
    'is_job',
    'recruiter_emails',
    'subject',
    'email_parts',
    'message',
    'reason'
];

function scoreParsedObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1;
    let score = 0;
    for (const key of EXPECTED_DRAFT_KEYS) {
        if (Object.hasOwn(obj, key)) score += 1;
    }
    return score;
}

function isEmailCandidateFragment(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const keys = Object.keys(obj);
    return keys.length > 0 && keys.every((key) => key === 'email' || key === 'source');
}

function parseJsonFromText(text) {
    const withoutThinking = String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();

    const cleaned = withoutThinking
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();

    // 1. Direct parse for clean JSON responses (reject prompt fragments like {email, source}).
    try {
        const direct = JSON.parse(cleaned);
        if (direct && typeof direct === 'object' && !Array.isArray(direct) && !isEmailCandidateFragment(direct) && scoreParsedObject(direct) >= 1) {
            return direct;
        }
    } catch {
        // Fall through to block extraction.
    }

    // 2. Check any fenced code blocks embedded in prose.
    const fencedMatches = [...withoutThinking.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
        const block = fencedMatches[i][1].trim();
        try {
            const parsed = JSON.parse(block);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !isEmailCandidateFragment(parsed) && scoreParsedObject(parsed) >= 1) {
                return parsed;
            }
        } catch {
            // Try balanced extraction inside this block next.
        }
    }

    // 3. Extract all string-aware balanced JSON objects and pick the best match
    //    (must contain at least 1 expected draft key; never accept unrelated objects like {email, source}).
    const candidates = extractBalancedJsonObjects(withoutThinking);
    let bestObject = null;
    let bestScore = 0;

    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || isEmailCandidateFragment(parsed)) continue;
            const score = scoreParsedObject(parsed);
            if (score >= 1 && score >= bestScore) {
                bestScore = score;
                bestObject = parsed;
            }
        } catch {
            // Ignore non-JSON brace blocks (e.g. prose or code snippets).
        }
    }

    if (bestObject) return bestObject;

    throw new Error('AI provider returned non-JSON mail content.');
}

function parseFormAnswersJson(text) {
    const withoutThinking = String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();

    const cleaned = withoutThinking
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();

    const isAnswersObject = (obj) => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
        if (obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers)) return true;
        return Object.keys(obj).some((key) => /^entry\.\d+$/.test(key));
    };

    try {
        const direct = JSON.parse(cleaned);
        if (isAnswersObject(direct)) return direct;
    } catch {
        // Fall through to block extraction.
    }

    const fencedMatches = [...withoutThinking.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
        try {
            const parsed = JSON.parse(fencedMatches[i][1].trim());
            if (isAnswersObject(parsed)) return parsed;
        } catch {
            // Try balanced extraction next.
        }
    }

    const candidates = extractBalancedJsonObjects(withoutThinking);
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
        try {
            const parsed = JSON.parse(candidates[i]);
            if (isAnswersObject(parsed)) return parsed;
        } catch {
            // Ignore invalid brace blocks.
        }
    }

    throw new Error('AI provider returned non-JSON form answers.');
}

module.exports = {
    extractBalancedJsonObjects,
    parseFormAnswersJson,
    parseJsonFromText
};
