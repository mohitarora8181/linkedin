function cleanInline(value) {
    return String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/^```[a-zA-Z]*\n?/g, '')
        .replace(/\n?```$/g, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function linkifyHtml(escapedLine) {
    return escapedLine.replace(
        /(https?:\/\/[^\s<)]+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi,
        (match) => {
            if (/^https?:\/\//i.test(match)) {
                return `<a href="${match}" style="color:#0a66c2;text-decoration:none;">${match}</a>`;
            }
            return `<a href="mailto:${match}" style="color:#0a66c2;text-decoration:none;">${match}</a>`;
        }
    );
}

function formatStructuredEmail(parts, { publicResumeUrl, resumeSummary } = {}) {
    if (!parts || typeof parts !== 'object' || Array.isArray(parts)) return '';

    const blocks = [];

    // 1. Salutation
    const salutation = cleanInline(parts.salutation).replace(/\n+/g, ' ').trim();
    if (salutation) {
        blocks.push(/[,!]$/.test(salutation) ? salutation : `${salutation},`);
    }

    // 2. Intro
    const intro = cleanInline(parts.intro).replace(/\s*\n\s*/g, ' ').trim();
    if (intro) {
        blocks.push(intro);
    }

    // 3. Body paragraph(s)
    const rawParas = Array.isArray(parts.paragraphs)
        ? parts.paragraphs
        : parts.para
            ? [parts.para]
            : parts.body
                ? [parts.body]
                : [];
    for (const rawPara of rawParas) {
        const cleaned = cleanInline(rawPara);
        if (!cleaned) continue;
        for (const subPara of cleaned.split(/\n\s*\n+/)) {
            const normalized = subPara.replace(/\s*\n\s*/g, ' ').trim();
            if (normalized) blocks.push(normalized);
        }
    }

    // 4. Closing / Call to action
    const closing = cleanInline(parts.closing).replace(/\s*\n\s*/g, ' ').trim();
    if (closing) {
        blocks.push(closing);
    }

    // 5. References / Links
    const rawRefs = Array.isArray(parts.references)
        ? parts.references
        : parts.references
            ? [parts.references]
            : [];
    const refLines = [];
    for (const rawRef of rawRefs) {
        const line = cleanInline(rawRef).replace(/\s*\n\s*/g, ' ').trim();
        if (line && !refLines.some((existing) => existing.toLowerCase() === line.toLowerCase())) {
            refLines.push(line);
        }
    }
    if (publicResumeUrl && !refLines.some((line) => line.includes(publicResumeUrl))) {
        refLines.unshift(`Resume: ${publicResumeUrl}`);
    }
    if (refLines.length > 0) {
        blocks.push(refLines.join('\n'));
    }

    // 6. Sign-off + Designation & Writer info
    const sig = parts.signature && typeof parts.signature === 'object' ? parts.signature : {};
    const resumeContact = resumeSummary?.contact && typeof resumeSummary.contact === 'object'
        ? resumeSummary.contact
        : {};
    const fallbackName = cleanInline(resumeContact.name || '');
    const fallbackTitle = cleanInline(
        (Array.isArray(resumeSummary?.roles) && resumeSummary.roles[0]?.title)
            || resumeSummary?.headline
            || ''
    );
    const fallbackContact = [resumeContact.phone, resumeContact.email]
        .map((v) => cleanInline(v))
        .filter(Boolean)
        .join(' | ');

    let signoff = cleanInline(sig.signoff || 'Best regards,').replace(/\n+/g, ' ').trim();
    if (!signoff.endsWith(',')) signoff += ',';

    const name = cleanInline(sig.name || fallbackName);
    const designation = cleanInline(sig.designation || fallbackTitle);
    const contact = cleanInline(sig.contact || fallbackContact);

    const signatureLines = [signoff];
    if (name) signatureLines.push(name);
    if (designation && designation !== name) signatureLines.push(designation);
    if (contact && contact !== name) signatureLines.push(contact);

    blocks.push(signatureLines.join('\n'));

    return blocks.join('\n\n');
}

function formatEmailBody(value) {
    if (!value) return '';

    // 1. Normalize line endings and unescape literal \n
    let text = String(value)
        .replace(/\r\n?/g, '\n')
        .replace(/\\n/g, '\n')
        .trim();

    if (!text) return '';

    // 2. Remove accidental markdown code fences
    text = text.replace(/^```[a-zA-Z]*\n?/g, '').replace(/\n?```$/g, '').trim();

    // 3. Remove accidental leading "Subject: ..." line from body
    text = text.replace(/^Subject:\s*[^\n]+\n+/i, '').trim();

    // 4. Strip markdown bold / italic markers (**text**, __text__, *text*)
    text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
               .replace(/__([^_]+)__/g, '$1')
               .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1');

    // 5. Extract greeting if present at the very beginning
    const greetingMatch = text.match(/^(?:(?:Hi|Hello|Hey)(?:\s+[^,\n!]+)?|Dear\s+[^,\n!]+)[,!]/i);
    let greeting = '';
    if (greetingMatch) {
        greeting = greetingMatch[0].trim();
        text = text.slice(greetingMatch[0].length).trim();
    }

    // 6. Extract sign-off and signature lines at the end
    const signoffRegex = /(?:\n\s*|\s+)(Best regards|Kind regards|Warm regards|Sincerely|With regards|Regards|Best|Thank you|Thanks)[,!]?\s*[\n\r]?\s*([\s\S]+)?$/i;
    const signoffMatch = text.match(signoffRegex);
    let closing = '';
    let signatureLines = '';
    if (signoffMatch && signoffMatch.index !== undefined) {
        const trailing = (signoffMatch[2] || '').trim();
        // Only capture trailing signature block if it looks like short signature lines (not prose paragraphs)
        const trailingLines = trailing ? trailing.split('\n').map((l) => l.trim()).filter(Boolean) : [];
        const looksLikeSignature = trailingLines.length <= 4 && trailingLines.every((l) => l.length <= 120);
        if (looksLikeSignature) {
            closing = signoffMatch[1].trim();
            if (!closing.endsWith(',')) closing += ',';
            signatureLines = trailingLines.join('\n');
            text = text.slice(0, signoffMatch.index).trim();
        }
    }

    // 7. Parse body into clean paragraphs
    const rawBlocks = text.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
    const bodyBlocks = [];

    for (const block of rawBlocks) {
        const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
        const isListOrLinks = lines.length > 1 && lines.every((l) => /^[-*•\d+.]\s+/.test(l) || /https?:\/\//i.test(l));

        if (isListOrLinks) {
            bodyBlocks.push(lines.join('\n'));
        } else {
            const normalizedParagraph = lines.join(' ').replace(/\s+/g, ' ').trim();
            if (normalizedParagraph) {
                bodyBlocks.push(normalizedParagraph);
            }
        }
    }

    // Fallback if no double newlines existed but single newlines separate sentences
    if (bodyBlocks.length === 1 && rawBlocks.length === 1) {
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.length > 1) {
            const looksLikeParagraphs = lines.every((l) => /[.!?:]$/.test(l) || /^[-*•\d+.]\s+/.test(l));
            if (looksLikeParagraphs) {
                bodyBlocks.length = 0;
                for (const line of lines) {
                    bodyBlocks.push(line);
                }
            }
        }
    }

    // 8. Reassemble email with proper spacing
    const parts = [];
    if (greeting) parts.push(greeting);
    for (const block of bodyBlocks) parts.push(block);
    if (closing) {
        parts.push(signatureLines ? `${closing}\n${signatureLines}` : closing);
    }

    return parts.join('\n\n');
}

function emailBodyToHtml(plainTextBody) {
    const formatted = formatEmailBody(plainTextBody);
    if (!formatted) return '';

    const paragraphs = formatted.split(/\n\s*\n+/);
    const htmlBlocks = paragraphs.map((block) => {
        const lines = block.split('\n').map((line) => linkifyHtml(escapeHtml(line)));
        return `<p style="margin:0 0 14px 0;line-height:1.55;">${lines.join('<br>')}</p>`;
    });

    return [
        '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;">',
        ...htmlBlocks,
        '</div>'
    ].join('\n');
}

module.exports = {
    emailBodyToHtml,
    formatEmailBody,
    formatStructuredEmail
};
