const { getDatabase } = require('../config/database');
const { HttpError } = require('../utils/http-error');
const { parseJsonFromText } = require('../utils/json-parse');
const { mapProfile } = require('../utils/database');
const { isGoogleFormUrl, resolveGoogleFormUrlRecursively } = require('../utils/google-form-url');
const { deriveFormResponseUrl, encodeFormSubmission, parseGoogleFormSchema } = require('../utils/google-form-parser');
const { getItemForUser } = require('./item.service');
const { getPublicResumeUrl } = require('./profile.service');
const { resolveAiConfigForUser } = require('./ai-config.service');
const { generateAiCompletionWithUsage } = require('./ai-provider.service');
const { recordAiUsage } = require('./ai-usage.service');
const { recordGroqKeyOutcome } = require('./groq-pool.service');
const { publishGoogleFormJob } = require('./queue.service');
const logger = require('../utils/logger');

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

async function fetchFormPage(rawUrl) {
    let targetUrl = rawUrl;
    if (!isGoogleFormUrl(targetUrl)) {
        const resolved = await resolveGoogleFormUrlRecursively(targetUrl);
        if (!resolved) throw new HttpError(400, 'URL does not resolve to a valid Google Form.');
        targetUrl = resolved;
    }

    const response = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'
        }
    });

    if (!response.ok) {
        throw new HttpError(502, `Unable to fetch Google Form (HTTP ${response.status}).`);
    }

    const finalUrl = response.url || targetUrl;
    const html = await response.text();
    if (/accounts\.google\.com/i.test(finalUrl) || /You need to sign in/i.test(html)) {
        throw new HttpError(422, 'This Google Form requires Google sign-in and cannot be auto-submitted.');
    }

    return { html, finalUrl };
}

function buildFormFillPrompt({ schema, resumeSummary, publicResumeUrl, userEmail, missingRequired = [] }) {
    const questions = schema.fields
        .filter((field) => field.entryId && field.type !== 'file_upload')
        .map((field) => ({
            entryId: field.entryId,
            question: field.title,
            description: field.description || undefined,
            type: field.type,
            required: field.required,
            ...(field.options.length > 0 ? { options: field.options } : {})
        }));

    return `You are filling out a job application Google Form strictly using the candidate's verified resume profile.
Never invent credentials, employers, years of experience, or personal details not supported by the resume.

Candidate email: ${userEmail || 'unavailable'}
Public resume URL: ${publicResumeUrl || 'unavailable'}
Candidate resume summary JSON:
${JSON.stringify(resumeSummary, null, 2).slice(0, 7500)}

Google Form title: ${schema.title}
Google Form description: ${schema.description || 'none'}
Form questions:
${JSON.stringify(questions, null, 2).slice(0, 9000)}

Rules:
- Return ONLY a strict JSON object mapping each entryId to its answer: {"answers": {"entry.12345": "value"}}.
- For "radio", "dropdown", and "linear_scale" questions, pick the EXACT string from "options".
- For "checkbox" questions, return a JSON array of exact strings from "options".
- For resume/CV/portfolio URL questions, supply the exact Public resume URL if available.
- For email questions, use the candidate's email from resume contact or Candidate email.
- For "date" questions, use YYYY-MM-DD format when known.
- If a non-required question has no supported answer, omit it or use "".
- Do not include markdown fences or commentary outside the JSON object.${missingRequired.length ? `\n\nCORRECTION REQUIRED: Your previous answer missed or provided invalid options for required field(s): ${missingRequired.join(', ')}. Please provide valid answers for all required questions.` : ''}`;
}

async function generateAnswersForForm({ schema, resumeSummary, publicResumeUrl, userId, itemId, userEmail }) {
    const aiConfig = await resolveAiConfigForUser({ userId });
    const maxAttempts = 2;
    let missingRequired = [];
    let lastEncoded = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const prompt = buildFormFillPrompt({
            schema,
            resumeSummary,
            publicResumeUrl,
            userEmail,
            missingRequired
        });

        let completion;
        try {
            completion = await generateAiCompletionWithUsage({
                config: aiConfig,
                prompt,
                maxTokens: aiConfig.provider === 'openrouter' ? 2400 : 1200,
                temperature: 0.1,
                responseFormat: 'auto'
            });
            if (aiConfig.source === 'platform' && aiConfig.keyFingerprint) {
                await recordGroqKeyOutcome({ keyFingerprint: aiConfig.keyFingerprint, success: true });
            }
        } catch (error) {
            if (aiConfig.source === 'platform' && aiConfig.keyFingerprint) {
                await recordGroqKeyOutcome({
                    keyFingerprint: aiConfig.keyFingerprint,
                    success: false,
                    status: error?.details?.status || error?.status || null,
                    errorMessage: error?.message
                });
            }
            throw error;
        }

        await recordAiUsage({
            userId,
            itemId,
            configId: aiConfig.configId,
            source: aiConfig.source,
            provider: aiConfig.provider,
            model: aiConfig.model,
            operation: 'google_form_fill',
            usage: completion.usage
        });

        const parsed = parseJsonFromText(completion.text);
        const answers = parsed?.answers && typeof parsed.answers === 'object' ? parsed.answers : parsed;
        const emailAddress = resumeSummary?.contact?.email || userEmail || '';

        const encoded = encodeFormSubmission({
            fields: schema.fields,
            answers,
            emailAddress,
            collectsEmail: schema.collectsEmail
        });
        lastEncoded = encoded;
        missingRequired = encoded.missingRequired;

        if (missingRequired.length === 0) {
            return encoded;
        }
    }

    if (lastEncoded?.missingRequired?.length) {
        throw new HttpError(422, `Could not safely answer required form field(s): ${lastEncoded.missingRequired.join(', ')}.`);
    }
    return lastEncoded;
}

async function submitGoogleFormForItem({ itemId, userId }) {
    const db = getDatabase();
    const item = await getItemForUser({ itemId, userId });
    if (!item.google_form_link) {
        throw new HttpError(400, 'This item does not contain a Google Form link.');
    }

    const [profileRows] = await db.execute(
        'SELECT resume_summary, public_resume_slug, user_email FROM linkerin_user_profiles WHERE user_id = ?',
        [userId]
    );
    const profile = mapProfile(profileRows[0]);
    if (!profile?.resume_summary) {
        throw new HttpError(409, 'Upload your resume before submitting Google Forms.');
    }

    const { html, finalUrl } = await fetchFormPage(item.google_form_link);
    const schema = parseGoogleFormSchema(html);

    if (schema.hasFileUpload && schema.fields.some((f) => f.type === 'file_upload' && f.required)) {
        throw new HttpError(422, 'This Google Form requires a file upload and cannot be auto-submitted. Please open it manually.');
    }

    const submittableFields = schema.fields.filter((f) => f.entryId && f.type !== 'file_upload');
    if (submittableFields.length === 0) {
        throw new HttpError(422, 'No auto-fillable fields were found in this Google Form.');
    }

    const publicResumeUrl = profile.public_resume_slug ? getPublicResumeUrl(profile.public_resume_slug) : null;
    const encoded = await generateAnswersForForm({
        schema,
        resumeSummary: profile.resume_summary,
        publicResumeUrl,
        userId,
        itemId,
        userEmail: profile.user_email || item.user_email
    });

    const responseUrl = deriveFormResponseUrl(finalUrl);
    const submitResponse = await fetch(responseUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT
        },
        body: encoded.body
    });

    if (!submitResponse.ok) {
        throw new HttpError(502, `Google Form rejected submission (HTTP ${submitResponse.status}).`);
    }

    await db.execute(
        `UPDATE linkerin_items
         SET form_submit_status = 'submitted',
             form_submit_error = NULL,
             form_submitted_at = CURRENT_TIMESTAMP(3),
             updated_at = CURRENT_TIMESTAMP(3)
         WHERE id = ? AND user_id = ?`,
        [itemId, userId]
    );

    logger.info(`Successfully submitted Google Form for item ${itemId}`, { userId, responseUrl });
    return getItemForUser({ itemId, userId });
}

async function markFormSubmitFailed({ itemId, userId, errorMessage }) {
    await getDatabase().execute(
        `UPDATE linkerin_items
         SET form_submit_status = 'failed',
             form_submit_error = ?,
             updated_at = CURRENT_TIMESTAMP(3)
         WHERE id = ? AND user_id = ?`,
        [String(errorMessage || 'Google Form submission failed.').slice(0, 1000), itemId, userId]
    );
}

async function queueGoogleFormSubmission({ itemId, userId, auto = false }) {
    const db = getDatabase();
    const item = await getItemForUser({ itemId, userId });
    if (!item.google_form_link) {
        throw new HttpError(400, 'This item does not contain a Google Form link.');
    }
    if (item.form_submit_status === 'submitted') {
        return { item, queued: false, alreadySubmitted: true };
    }
    if (item.form_submit_status === 'queued') {
        return { item, queued: true };
    }

    const [profileRows] = await db.execute(
        'SELECT resume_summary, auto_form_submit_enabled FROM linkerin_user_profiles WHERE user_id = ?',
        [userId]
    );
    if (!profileRows[0]?.resume_summary) {
        throw new HttpError(409, 'Upload your resume before submitting Google Forms.');
    }
    if (auto && !profileRows[0]?.auto_form_submit_enabled) {
        return { item, queued: false, skipped: true };
    }

    await db.execute(
        `UPDATE linkerin_items
         SET form_submit_status = 'queued',
             form_submit_error = NULL,
             updated_at = CURRENT_TIMESTAMP(3)
         WHERE id = ? AND user_id = ? AND form_submit_status IN ('idle', 'failed')`,
        [itemId, userId]
    );

    try {
        await publishGoogleFormJob({ itemId, userId, auto });
    } catch (error) {
        await markFormSubmitFailed({
            itemId,
            userId,
            errorMessage: 'Unable to queue Google Form submission. Try again later.'
        });
        throw new HttpError(503, 'Unable to queue Google Form submission. Try again later.');
    }

    return { item: await getItemForUser({ itemId, userId }), queued: true };
}

async function updateAutoFormSubmitSetting({ enabled, userId }) {
    if (typeof enabled !== 'boolean') {
        throw new HttpError(400, 'Auto Form Submit setting must be true or false.');
    }

    if (enabled) {
        const [profiles] = await getDatabase().execute(
            'SELECT resume_summary FROM linkerin_user_profiles WHERE user_id = ?',
            [userId]
        );
        if (!profiles[0]?.resume_summary) {
            throw new HttpError(409, 'Upload your resume before enabling Auto Form Submit.');
        }
    }

    await getDatabase().execute(
        'UPDATE linkerin_user_profiles SET auto_form_submit_enabled = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE user_id = ?',
        [enabled, userId]
    );
    return enabled;
}

module.exports = {
    markFormSubmitFailed,
    queueGoogleFormSubmission,
    submitGoogleFormForItem,
    updateAutoFormSubmitSetting
};
