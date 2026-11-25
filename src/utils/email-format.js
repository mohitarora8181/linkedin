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

    // 6. Extract sign-off and signature name at the end
    // Matches e.g. "Best regards,\nJohn Doe" or "Best regards, John Doe" or "Sincerely,\nJane"
    const signoffRegex = /(?:\n\s*|\s+)(Best regards|Kind regards|Warm regards|Sincerely|With regards|Regards|Best|Thank you|Thanks)[,!]?\s*[\n\r]?\s*([^\n\r.]+)?$/i;
    const signoffMatch = text.match(signoffRegex);
    let closing = '';
    let signatureName = '';
    if (signoffMatch && signoffMatch.index !== undefined) {
        closing = signoffMatch[1].trim();
        if (!closing.endsWith(',')) closing += ',';
        signatureName = (signoffMatch[2] || '').trim();
        text = text.slice(0, signoffMatch.index).trim();
    }

    // 7. Parse body into clean paragraphs
    const rawBlocks = text.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
    const bodyBlocks = [];

    for (const block of rawBlocks) {
        const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
        const isList = lines.length > 1 && lines.every((l) => /^[-*•\d+.]\s+/.test(l));

        if (isList) {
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
    if (greeting) {
        parts.push(greeting);
    }
    for (const block of bodyBlocks) {
        parts.push(block);
    }
    if (closing) {
        if (signatureName) {
            parts.push(`${closing}\n${signatureName}`);
        } else {
            parts.push(closing);
        }
    }

    return parts.join('\n\n');
}

module.exports = { formatEmailBody };
