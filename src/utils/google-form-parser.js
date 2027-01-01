const TYPE_LABELS = {
    0: 'short_text',
    1: 'paragraph',
    2: 'radio',
    3: 'dropdown',
    4: 'checkbox',
    5: 'linear_scale',
    7: 'grid',
    9: 'date',
    10: 'time',
    13: 'file_upload'
};

function extractPublicLoadData(html) {
    const source = String(html || '');
    const marker = 'FB_PUBLIC_LOAD_DATA_';
    const markerIndex = source.indexOf(marker);
    if (markerIndex === -1) return null;

    const eqIndex = source.indexOf('=', markerIndex);
    if (eqIndex === -1) return null;

    const startIndex = source.indexOf('[', eqIndex);
    if (startIndex === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = startIndex; i < source.length; i += 1) {
        const ch = source[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inString) {
            if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '[') depth += 1;
        else if (ch === ']') {
            depth -= 1;
            if (depth === 0) {
                try {
                    return JSON.parse(source.slice(startIndex, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

function parseGoogleFormSchema(html) {
    const data = extractPublicLoadData(html);
    if (!Array.isArray(data) || !Array.isArray(data[1])) {
        throw new Error('Could not read Google Form fields. The form may require sign-in or is unavailable.');
    }

    const formInfo = data[1];
    const title = String(formInfo[8] || data[3] || '').trim() || 'Google Form';
    const description = typeof formInfo[0] === 'string' ? formInfo[0].trim() : '';
    const rawItems = Array.isArray(formInfo[1]) ? formInfo[1] : [];

    // Google sets data[1][10][6] !== 0 when collecting respondent email addresses
    const settings = Array.isArray(formInfo[10]) ? formInfo[10] : [];
    const collectsEmail = Number(settings[6] || 0) !== 0;

    const fields = [];
    let hasFileUpload = false;

    for (const item of rawItems) {
        if (!Array.isArray(item)) continue;
        const typeCode = Number(item[3]);
        const fieldTitle = String(item[1] || '').trim();
        const fieldDescription = typeof item[2] === 'string' ? item[2].trim() : '';
        const entries = Array.isArray(item[4]) ? item[4] : [];

        // Skip section headers (8), images (6), videos (11)
        if (!entries.length) continue;

        if (typeCode === 13) {
            hasFileUpload = true;
            fields.push({
                entryId: entries[0]?.[0] != null ? `entry.${entries[0][0]}` : null,
                title: fieldTitle,
                description: fieldDescription,
                type: 'file_upload',
                required: Boolean(entries[0]?.[2]),
                options: []
            });
            continue;
        }

        const type = TYPE_LABELS[typeCode] || 'short_text';

        // Grid questions have multiple sub-entry rows
        if (typeCode === 7 && entries.length > 1) {
            for (const subEntry of entries) {
                if (!Array.isArray(subEntry) || subEntry[0] == null) continue;
                const rowLabel = Array.isArray(subEntry[3]) ? subEntry[3].filter(Boolean).join(' ') : '';
                const options = Array.isArray(subEntry[1])
                    ? subEntry[1].map((opt) => String(opt?.[0] ?? '')).filter(Boolean)
                    : [];
                fields.push({
                    entryId: `entry.${subEntry[0]}`,
                    title: rowLabel ? `${fieldTitle} - ${rowLabel}` : fieldTitle,
                    description: fieldDescription,
                    type: 'radio',
                    required: Boolean(subEntry[2]),
                    options
                });
            }
            continue;
        }

        const firstEntry = entries[0];
        if (!Array.isArray(firstEntry) || firstEntry[0] == null) continue;

        const rawOptions = Array.isArray(firstEntry[1]) ? firstEntry[1] : [];
        const options = rawOptions
            .map((opt) => (Array.isArray(opt) ? String(opt[0] ?? '') : ''))
            .filter(Boolean);
        const allowOther = rawOptions.some((opt) => Array.isArray(opt) && opt[4] === 1);

        fields.push({
            entryId: `entry.${firstEntry[0]}`,
            title: fieldTitle,
            description: fieldDescription,
            type,
            required: Boolean(firstEntry[2]),
            options,
            ...(allowOther ? { allowOther: true } : {})
        });
    }

    return {
        title,
        description,
        collectsEmail,
        hasFileUpload,
        fields
    };
}

function deriveFormResponseUrl(viewUrl) {
    const parsed = new URL(viewUrl);
    const path = parsed.pathname.replace(/\/+$/, '');
    if (path.endsWith('/formResponse')) {
        return `${parsed.origin}${path}`;
    }
    if (path.endsWith('/viewform')) {
        return `${parsed.origin}${path.slice(0, -'/viewform'.length)}/formResponse`;
    }
    if (path.includes('/forms/d/e/')) {
        return `${parsed.origin}${path}/formResponse`;
    }
    return `${parsed.origin}${path}/formResponse`;
}

function encodeFormSubmission({ fields, answers, emailAddress, collectsEmail }) {
    const params = new URLSearchParams();
    const missingRequired = [];

    if (collectsEmail && emailAddress) {
        params.append('emailAddress', String(emailAddress).trim());
    }

    for (const field of fields) {
        if (!field.entryId || field.type === 'file_upload') continue;
        const rawValue = answers?.[field.entryId];

        if (field.type === 'checkbox') {
            const list = Array.isArray(rawValue)
                ? rawValue.map((v) => String(v ?? '').trim()).filter(Boolean)
                : rawValue
                    ? [String(rawValue).trim()]
                    : [];

            const matched = [];
            for (const item of list) {
                const exact = field.options.find((opt) => opt.toLowerCase() === item.toLowerCase());
                if (exact) {
                    matched.push(exact);
                } else if (field.allowOther) {
                    params.append(field.entryId, '__other_option__');
                    params.append(`${field.entryId}.other_option_response`, item);
                    matched.push(item);
                }
            }
            for (const item of list) {
                const exact = field.options.find((opt) => opt.toLowerCase() === item.toLowerCase());
                if (exact) params.append(field.entryId, exact);
            }

            if (field.required && matched.length === 0) {
                missingRequired.push(field.title || field.entryId);
            }
            continue;
        }

        const value = Array.isArray(rawValue)
            ? String(rawValue[0] ?? '').trim()
            : rawValue === null || rawValue === undefined
                ? ''
                : String(rawValue).trim();

        if (!value) {
            if (field.required) missingRequired.push(field.title || field.entryId);
            continue;
        }

        if ((field.type === 'radio' || field.type === 'dropdown' || field.type === 'linear_scale') && field.options.length > 0) {
            const exact = field.options.find((opt) => opt.toLowerCase() === value.toLowerCase());
            if (exact) {
                params.append(field.entryId, exact);
            } else if (field.allowOther) {
                params.append(field.entryId, '__other_option__');
                params.append(`${field.entryId}.other_option_response`, value);
            } else if (field.required) {
                missingRequired.push(field.title || field.entryId);
            }
            continue;
        }

        params.append(field.entryId, value);
    }

    return {
        body: params.toString(),
        missingRequired
    };
}

function buildPrefilledFormUrl({ viewUrl, encodedBody }) {
    const parsed = new URL(viewUrl);
    let path = parsed.pathname.replace(/\/+$/, '');
    if (path.endsWith('/formResponse')) {
        path = `${path.slice(0, -'/formResponse'.length)}/viewform`;
    } else if (/\/edit$/i.test(path)) {
        path = `${path.slice(0, -'/edit'.length)}/viewform`;
    } else if (!path.endsWith('/viewform')) {
        path = `${path}/viewform`;
    }

    const params = new URLSearchParams();
    params.set('usp', 'pp_url');
    if (encodedBody) {
        const answerParams = new URLSearchParams(encodedBody);
        for (const [key, value] of answerParams.entries()) {
            if (key === 'emailAddress') continue;
            params.append(key, value);
        }
    }
    return `${parsed.origin}${path}?${params.toString()}`;
}

module.exports = {
    buildPrefilledFormUrl,
    deriveFormResponseUrl,
    encodeFormSubmission,
    extractPublicLoadData,
    parseGoogleFormSchema
};
