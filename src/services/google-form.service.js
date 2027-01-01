const { getDatabase } = require('../config/database');
const { HttpError } = require('../utils/http-error');
const { parseFormAnswersJson } = require('../utils/json-parse');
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

    if (/\/forms\/d\/[^/]+\/edit/i.test(targetUrl)) {
        targetUrl = targetUrl.replace(/\/edit(\?.*)?$/i, '/viewform$1');
    }

    const response = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'
        }
    });

    if (response.status === 401 || response.status === 403) {
        throw new HttpError(
            422,
            'This Google Form requires Google sign-in or restricted access and cannot be auto-submitted. Please open it manually.'
        );
    }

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
            q: field.title,
            type: field.type,
            required: field.required,
            ...(field.description ? { hint: field.description } : {}),
            ...(field.options.length > 0 ? { options: field.options } : {})
        }));

    return `Fill this Google Form using ONLY the candidate resume data. Do not invent facts.

Candidate email: ${userEmail || 'unavailable'}
Public resume URL: ${publicResumeUrl || 'unavailable'}
Resume: ${JSON.stringify(resumeSummary).slice(0, 6000)}

Form title: ${schema.title}
Questions: ${JSON.stringify(questions).slice(0, 8000)}

Return JSON only:
{"answers":{"entry.ID":"answer"}}

Rules:
- Use exact option strings for radio/dropdown/linear_scale.
- Use an array of exact option strings for checkbox.
- Use the Public resume URL for resume/CV/portfolio link fields.
- Use YYYY-MM-DD for dates.
- Leave optional unknown fields empty ("").
- No markdown or extra text.${missingRequired.length ? `\nFix missing/invalid required fields: ${missingRequired.join(', ')}` : ''}`;
}

async function generateAnswersForForm({ schema, resumeSummary, publicResumeUrl, userId, itemId, userEmail }) {
    const aiConfig = await resolveAiConfigForUser({ userId });
    const userParams = aiConfig.generationParams || {};
    const defaultMaxTokens = aiConfig.provider === 'openrouter' ? 4096 : 2400;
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
                maxTokens: userParams.maxTokens ?? defaultMaxTokens,
                temperature: userParams.temperature ?? 0.1,
                topP: userParams.topP,
                topK: userParams.topK,
                reasoningEffort: userParams.reasoningEffort ?? 'low',
                reasoningFormat: 'hidden',
                responseFormat: userParams.responseFormat ?? 'auto'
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

        const parsed = parseFormAnswersJson(completion.text);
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
