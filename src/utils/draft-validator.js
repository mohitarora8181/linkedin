function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function parseBoolish(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes'].includes(normalized)) return true;
        if (['false', '0', 'no', 'null', ''].includes(normalized)) return false;
    }
    return null;
}

function validateDraftResponse(result, { itemType = 'post', hasBulkEmailRecipients = false } = {}) {
    const missingKeys = [];

    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        return {
            valid: false,
            missingKeys: [
                'is_job_related',
                'recruiter_emails',
                'subject',
                'email_parts',
                'reason'
            ]
        };
    }

    const rawJobFlag = result.is_job_related
        ?? result.isJobRelated
        ?? result.job_related
        ?? result.is_job;
    const parsedJobFlag = parseBoolish(rawJobFlag);

    if (parsedJobFlag === null && !hasBulkEmailRecipients && itemType === 'post') {
        missingKeys.push('is_job_related');
    }

    if (!Array.isArray(result.recruiter_emails)) {
        missingKeys.push('recruiter_emails');
    }

    if (!isNonEmptyString(result.reason)) {
        missingKeys.push('reason');
    }

    const shouldHaveDraft = itemType === 'outreach'
        || itemType === 'job'
        || hasBulkEmailRecipients
        || parsedJobFlag === true;

    if (shouldHaveDraft) {
        if (!isNonEmptyString(result.subject)) {
            missingKeys.push('subject');
        }

        const parts = result.email_parts;
        const hasFallbackMessage = isNonEmptyString(result.message);

        if (!parts || typeof parts !== 'object' || Array.isArray(parts)) {
            if (!hasFallbackMessage) {
                missingKeys.push(
                    'email_parts.salutation',
                    'email_parts.intro',
                    'email_parts.paragraphs',
                    'email_parts.closing',
                    'email_parts.references',
                    'email_parts.signature'
                );
            } else {
                missingKeys.push('email_parts');
            }
        } else {
            if (!isNonEmptyString(parts.salutation)) missingKeys.push('email_parts.salutation');
            if (!isNonEmptyString(parts.intro)) missingKeys.push('email_parts.intro');
            const paras = Array.isArray(parts.paragraphs)
                ? parts.paragraphs.filter((p) => isNonEmptyString(p))
                : isNonEmptyString(parts.para)
                    ? [parts.para]
                    : [];
            if (paras.length === 0) missingKeys.push('email_parts.paragraphs');
            if (!isNonEmptyString(parts.closing)) missingKeys.push('email_parts.closing');
            if (!Array.isArray(parts.references)) missingKeys.push('email_parts.references');

            const sig = parts.signature;
            if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
                missingKeys.push('email_parts.signature');
            } else {
                if (!isNonEmptyString(sig.signoff)) missingKeys.push('email_parts.signature.signoff');
                if (!isNonEmptyString(sig.name)) missingKeys.push('email_parts.signature.name');
            }
        }
    }

    return {
        valid: missingKeys.length === 0,
        missingKeys
    };
}

function buildDraftRepairPrompt({ originalPrompt, previousResponseText, missingKeys, parseErrorMessage }) {
    const snippet = String(previousResponseText || '').trim().slice(0, 3000);
    const issueLine = parseErrorMessage
        ? `Your previous response could not be parsed as valid draft JSON (${parseErrorMessage}).`
        : `Your previous response missed or left empty these required keys: ${missingKeys.join(', ')}.`;

    return `${originalPrompt}

---
CORRECTION REQUIRED — RETRY ATTEMPT:
${issueLine}
${snippet ? `Previous response (fix this and do not omit any required fields):\n${snippet}\n` : ''}
Please correct and send the FULL valid JSON response only, with NO markdown, NO commentary, and ALL required keys properly filled:
{"is_job_related":true,"recruiter_emails":["email@example.com"],"subject":"specific subject","email_parts":{"salutation":"Hi Name,","intro":"...","paragraphs":["..."],"closing":"...","references":["Resume: https://..."],"signature":{"signoff":"Best regards,","name":"Full Name","designation":"Current Role","contact":"phone | email"}},"message":null,"linkedin_message_draft":"message or null","whatsapp_phone":"phone from the candidate list or null","whatsapp_message_draft":"message or null","reason":"one concise sentence"}`;
}

module.exports = {
    buildDraftRepairPrompt,
    validateDraftResponse
};
