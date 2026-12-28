const { getDatabase } = require('../config/database');
const { mapItem, mapProfile, serializeJson } = require('../utils/database');
const logger = require('../utils/logger');
const { formatEmailBody, formatStructuredEmail } = require('../utils/email-format');
const { buildDraftRepairPrompt, validateDraftResponse } = require('../utils/draft-validator');
const { parseJsonFromText } = require('../utils/json-parse');
const { queueAutoEmailForItem } = require('./gmail.service');
const { createBulkEmailBatchFromDraft } = require('./bulk-email.service');
const { getPublicResumeUrl } = require('./profile.service');
const { resolveAiConfigForUser } = require('./ai-config.service');
const { generateAiCompletionWithUsage } = require('./ai-provider.service');
const { recordAiUsage } = require('./ai-usage.service');
const { recordGroqKeyOutcome } = require('./groq-pool.service');

const MAX_EMAIL_CANDIDATES_FOR_PROMPT = 100;

function parseBooleanFlag(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes'].includes(normalized)) return true;
        if (['false', '0', 'no', 'null', ''].includes(normalized)) return false;
    }
    return false;
}

async function getItem(itemId) {
    const [rows] = await getDatabase().execute('SELECT * FROM linkerin_items WHERE id = ?', [itemId]);
    const data = mapItem(rows[0]);
    if (!data) throw new Error(`AI item not found: ${itemId}`);
    return data;
}

async function getResumeProfile(userId) {
    const [rows] = await getDatabase().execute(
        'SELECT resume_summary, public_resume_slug FROM linkerin_user_profiles WHERE user_id = ?',
        [userId]
    );
    const data = mapProfile(rows[0]);
    return data ? {
        summary: data.resume_summary,
        publicResumeUrl: data.public_resume_slug ? getPublicResumeUrl(data.public_resume_slug) : null
    } : null;
}

async function updateAiFields(itemId, values) {
    const normalized = { ...values };
    if (Object.hasOwn(normalized, 'ai_mail')) normalized.ai_mail = serializeJson(normalized.ai_mail);
    const fields = Object.keys(normalized);
    await getDatabase().execute(`UPDATE linkerin_items SET ${fields.map((field) => `${field} = ?`).join(', ')}, ai_updated_at = CURRENT_TIMESTAMP(3), updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`, [...fields.map((field) => normalized[field]), itemId]);
    return getItem(itemId);
}

async function markAiQueued({ itemId }) {
    return updateAiFields(itemId, {
        ai_error: null,
        ai_mail: null,
        linkedin_message_draft: null,
        ai_status: 'queued',
        is_job_related: null,
        recruiter_email: null
    });
}

async function markAiFailed({ errorMessage, itemId }) {
    return updateAiFields(itemId, {
        ai_error: errorMessage,
        ai_status: 'failed'
    });
}

function buildVerbosePrompt({ item, resumeSummary }) {
    return `You are generating a ready-to-send email draft for a LinkedIn opportunity. The output will be sent as-is with no manual editing, so it must be complete, accurate, and free of any placeholder or filler text.

    Candidate resume summary JSON:
    ${JSON.stringify(resumeSummary, null, 2)}

    LinkedIn item type: ${item.item_type}
    LinkedIn scraped content JSON:
    ${JSON.stringify(item.content, null, 2)}

    Follow these steps in order. Do not skip steps, and do not reveal your step-by-step reasoning in the output — only the final JSON.

    STEP 1 — Verify the content itself is job-related:
    - For item_type "job", always treat it as job related.
    - For item_type "post": First, scan for ANY of the following hard-trigger signals — if even one is present, immediately set is_job_related to true and skip the rest of this step:
        • Phrases like "we are hiring", "we're hiring", "hiring for", "looking for", "join our team", "open position", "job opening", "vacancy", "apply now", "now hiring"
        • A structured list of: Position/Role/Title + Location + Shift/Timing + Experience/Qualification
        • A "How to Apply" section, even informal (e.g., "DM me", "send your resume", "share your CV")
        • An application email address mentioned in the body (e.g., "send resume to xxx@company.com")
        • Tags like #hiring, #jobs, #recruitment, #careers, #jobopenings, #opportunity
        • Explicit mention of salary, CTC, stipend, shift timings for a role
    - Only set is_job_related to false if NONE of the above signals are present AND the post is clearly a general update, opinion, celebration, article share, or personal milestone completely unrelated to any hiring activity. Err strongly on the side of true — it is far worse to miss a real job post than to classify a borderline post as job-related.

    STEP 2 — Determine whether the author is the direct recruiter/hiring contact:
    - Check whether the post/job author is personally offering or hiring for this role (their own team's opening, or they are the hiring manager/recruiter/founder referenced in the content) versus simply sharing, reposting, or reacting to someone else's opportunity.
    - This determination does NOT change is_job_related — it only changes how the email is addressed and greeted in Step 5. Note your finding briefly in "reason" regardless of outcome (e.g. "author is the hiring manager for this role" or "author is resharing another company's opening, not the direct hiring contact").

    STEP 3 — Find ALL contact emails:
    - Look for recruiter or contact emails anywhere in the job/post text.
    - Collect every distinct email address you find. Return them as an ordered JSON array in recruiter_emails: place emails explicitly attributed to the post author or a named hiring contact first, then emails from other named contacts.
    - If no valid contact email is found anywhere, use an empty array []. Never guess, construct, or auto-format an email address.

    STEP 4 — Experience matching & content selection:
    - Determine candidate's verified total experience from resumeSummary (e.g. 1st-level / ~1 year, 2+ years, etc.).
    - Compare candidate's experience against the experience required in the opportunity (e.g. 1st-level vs. 2+, 3+, 4+ years, Senior, Lead).
    - If experience levels match (e.g. 1st-level requirement and candidate has 1st-level experience, or candidate meets the required years): apply directly for the specified position, selecting the 1-2 roles, 0-1 project, and 3-6 skills from resumeSummary that directly strengthen fit.
    - If there is an experience gap (opportunity asks for 2+, 3+, 4+ years while candidate has 1+ year or entry-level): do NOT apply directly for the senior position. Instead, frame the application and LinkedIn draft as a GENERAL / EXPLORATORY APPLICATION for any suitable or respected opening (such as entry-level, junior, or upcoming roles) within their organization. Highlight candidate's actual verified 1+ year experience and core technical strengths.
    - When referencing a role, project, or achievement, keep the attribution exactly as it appears in resumeSummary — never attach an achievement, skill, or impact line to the wrong role, company, or project.

    STEP 4b — Detect email format instructions in the post/job content:
    - Carefully read the post/job description for any explicit instructions about HOW to apply or format the email (e.g. "use this subject line:", "email format:", "send your application with the following structure:", "mention X in the subject", "include your GitHub/LinkedIn/portfolio", specific templates or bullet-point requirements).
    - If such instructions are found, your email MUST follow that format EXACTLY, filling in the candidate's real details from resumeSummary where required. Do NOT override the instructed format with your own structure.
    - If no format instructions are found, use the default format described in Step 5.
    - Note any detected format requirement briefly in the "reason" field.

    STEP 5 — Write the email:
    - Greeting: if Step 2 found the author is the direct hiring contact and their name is available, greet them by name. If the author is not the direct hiring contact, or no name is available, use a neutral professional greeting (e.g. "Hi," or "Hello,") rather than guessing a name or company HR title.
    - Subject must be concise, specific, and reference the actual role or company from the content — never generic (e.g. not "Application for Job Opportunity"). If Step 4b found a required subject format, use that format exactly.
    - Message must be a short, personalized cover-email body (120-180 words) that connects the specific opportunity to the specific resume details selected in Step 4. It must read as a finished, formal, natural email a human would send — not a template, and concise enough for a busy recruiter to read in under 30 seconds. If Step 4b found a required email body format or template, follow it exactly instead of this default guidance.
    - Format the message for email readability: a one-line greeting, then a blank line, then 2-3 short body paragraphs (2-4 sentences each) separated by blank lines, then a blank line, then a closing line and sign-off. Use "\\n\\n" between each paragraph/section so it renders as distinct blocks in an email client. Do not use bullet points, markdown, headers, or bold/italic syntax inside the message — plain, well-spaced prose only. (Override this format only if Step 4b detected a specific required format.)
    - Keep each paragraph focused on one idea: paragraph 1 = the hook referencing the specific opportunity, paragraph 2 = the selected relevant background/fit from Step 4, final short paragraph = a clear, low-friction next step or ask.
    - Sign the message using the candidate's actual name from resumeSummary if present. If the candidate's name is not present, end with "Best regards," and no name line, rather than any bracketed placeholder.
    - Never use placeholder text of any kind (e.g. "[Your Name]", "[Company]", "[mention experience here]", "Dear Hiring Manager" as a guess when a real name is available). If a detail is missing, omit that sentence/line entirely or phrase around it naturally — do not leave a gap or bracket for the user to fill in.
    - Do not invent or assume: experience, skills, certifications, links, email addresses, company names, role titles, salary, location, or any fact not explicitly present in resumeSummary or the LinkedIn content. If uncertain about a fact, exclude it rather than include it.
    STEP 5b — Write a structured, formal LinkedIn primary referral & outreach message draft:
    - Analyze whether the post or job content semantically indicates that the candidate can connect with, direct message (DM), or share a brief CV/referral request with the post author or recruiter (e.g. author mentions "DM me", "reach out", "connect", "let's talk", or is actively hiring/referring for a role).
    - If appropriate, draft a formal, high-converting primary referral message (60-100 words) formatted cleanly into 3 distinct sections separated by "\\n\\n":
        Section 1 — Formal Salutation: "Hi [Author First Name]," (use author's real first name from content if available, else "Hi," or "Hello," — never use bracketed placeholders like "[Name]").
        Section 2 — Referral Pitch: Reference the specific opportunity/role from the post, state interest, and highlight 1-2 key achievements or core skills from resumeSummary that directly demonstrate strong fit.
        Section 3 — Call to Action & Sign-off: Respectfully request a referral, open position contact, or brief conversation (e.g., "I would be grateful for a quick chat or referral for this opening. Thank you for your time!"), signed off with the candidate's real name from resumeSummary.
    - Ensure it is polished, professional, well-structured, and ready to send as a primary LinkedIn referral message — free of markdown, bullet points, filler text, or placeholders.
    - If the post/job is not suitable for a direct message (or is_job_related is false), set linkedin_message_draft to null.

    The "reason" field must briefly state, in one sentence, why is_job_related was set to true or false, and if true, whether the author was found to be the direct hiring contact or not, and whether any email format instructions were detected.

    Return strict JSON only, in exactly this shape, with no markdown, no code fences, and no text outside the JSON object:
    {
    "is_job_related": true,
    "recruiter_emails": ["email@example.com"],
    "subject": "email subject or null",
    "message": "email body or null",
    "linkedin_message_draft": "short linkedin message or null",
    "reason": "short reason for decision"
    }`;
}

function truncateText(value, maxLength) {
    const text = String(value ?? '').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength)}\n[truncated]` : text;
}

function compactValue(value, { maxArrayLength = 8, maxObjectKeys = 20, maxStringLength = 900 } = {}, depth = 0) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return typeof value === 'string' ? truncateText(value, maxStringLength) : value;
    }

    if (depth > 4) return '[nested data omitted]';
    if (Array.isArray(value)) return value.slice(0, maxArrayLength).map((entry) => compactValue(entry, { maxArrayLength, maxObjectKeys, maxStringLength }, depth + 1));

    return Object.fromEntries(
        Object.entries(value)
            .slice(0, maxObjectKeys)
            .map(([key, entry]) => [key, compactValue(entry, { maxArrayLength, maxObjectKeys, maxStringLength }, depth + 1)])
    );
}

function compactItemContent(item) {
    const content = item.content || {};
    if (item.item_type === 'post' || item.item_type === 'outreach') {
        return {
            author: compactValue(content.author, { maxStringLength: 300 }),
            content: truncateText(content.content, 7000)
        };
    }

    return {
        title: truncateText(content.title, 500),
        company: compactValue(content.company, { maxStringLength: 300 }),
        location: truncateText(content.location, 300),
        description: truncateText(content.description, 7000),
        recruiter: compactValue(content.recruiter, { maxStringLength: 300 }),
        additional_details: compactValue(content.additional_details, { maxStringLength: 400 })
    };
}

function collectEmailCandidates(item) {
    const candidates = [];
    const seen = new Set();
    const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

    function collect(text, source) {
        for (const match of String(text || '').matchAll(emailPattern)) {
            const email = match[0].toLowerCase();
            if (!seen.has(email)) {
                seen.add(email);
                candidates.push({ email, source });
            }
        }
    }

    const content = item.content || {};
    if (item.item_type === 'post' || item.item_type === 'outreach') {
        collect(content.content, 'post body');
    } else {
        collect(content.description, 'job description');
        collect(content.recruiter?.email, 'recruiter profile');
    }

    return candidates;
}

function collectPhoneCandidates(item) {
    const content = item.content || {};
    const searchableText = item.item_type === 'post' || item.item_type === 'outreach'
        ? String(content.content || '')
        : [content.description, content.recruiter?.phone].filter(Boolean).join('\n');
    const candidates = new Map();
    const phonePattern = /(?<!\d)(?:\+|00)?\d(?:[\d(). -]*\d){6,14}(?!\d)/g;

    for (const match of searchableText.matchAll(phonePattern)) {
        const phone = match[0].trim();
        const digits = phone.replace(/\D/g, '');
        if (digits.length >= 8 && digits.length <= 15 && !candidates.has(digits)) {
            candidates.set(digits, phone);
        }
    }

    return [...candidates.values()].slice(0, 20);
}

function toBoundedJson(value, maxCharacters) {
    const serialized = JSON.stringify(value);
    if (serialized.length <= maxCharacters) return serialized;

    return JSON.stringify({
        truncated: true,
        excerpt: serialized.slice(0, Math.max(0, maxCharacters - 80))
    });
}

function buildPrompt({ item, resumeSummary, emailCandidates, publicResumeUrl }) {
    const compactResume = compactValue(resumeSummary, { maxArrayLength: 6, maxObjectKeys: 18, maxStringLength: 900 });
    const compactContent = compactItemContent(item);
    const resumeJson = toBoundedJson(compactResume, 7500);
    const contentJson = toBoundedJson(compactContent, 11000);
    const phoneCandidates = collectPhoneCandidates(item);

    return `${item.item_type === 'outreach'
        ? 'Generate a finished email draft and a LinkedIn outreach message in response to this pasted recruiter message.'
        : 'Generate a finished email draft and an optional LinkedIn outreach message for this LinkedIn opportunity.'} Use only the supplied data. Never invent facts, names, skills, links, or emails. The candidate profile claims must be factually correct, traceable to the supplied resume, and written in natural human language. Return JSON only.

Opportunity type: ${item.item_type === 'outreach' ? 'Pasted recruiter message' : item.item_type}
Opportunity data: ${contentJson}
Candidate resume: ${resumeJson}
Public resume URL: ${publicResumeUrl || 'unavailable'}
Email candidates found in the source: ${JSON.stringify(emailCandidates.slice(0, MAX_EMAIL_CANDIDATES_FOR_PROMPT))}
Phone number candidates found in the source: ${JSON.stringify(phoneCandidates)}
Bulk email trigger: ${item.item_type === 'post' && emailCandidates.length >= 5
        ? 'This post contains at least five distinct source email addresses. Treat it as job-related and generate a usable email draft for a bulk email batch.'
        : 'Not triggered.'}

Rules:
0. Write every generated email, LinkedIn, and WhatsApp message draft strictly in the candidate's first-person voice, using "I", "me", and "my" as appropriate. Never describe or refer to the candidate in third person (for example, "the candidate has" or "[Name] has").
1. For outreach items, always set is_job_related true. For LinkedIn job items, set it true. For LinkedIn posts, set is_job_related true when it clearly contains hiring, a role, an application path, job hashtags, compensation, or an application email. Prefer true for borderline hiring content. Never set is_job_related to false because of an experience gap, missing skill, location, or seniority mismatch. Always set it true when the bulk email trigger above is active.
2. Choose recruiter_emails only from Email candidates found in the source. Select only an email that is clearly a recruiter, hiring manager, company careers/HR inbox, job application contact, or explicitly named contact for this opportunity. Exclude the candidate's own email, unrelated business emails, and newsletter/support addresses. If an author only shares another company's post, do not use the author's email unless they explicitly invite applications. Keep direct application/contact emails first. Return [] when no candidate is clearly suitable. Never guess or construct an email. When the bulk email trigger is active, recipient selection is handled deterministically from all distinct source emails, so do not omit addresses based on this relevance filter.
3. Decide whether the author is the direct hiring contact. Mention that briefly in reason.
4. Candidate profile accuracy is mandatory:
   - Every claim about the candidate's job title, employer, duration, achievement, project, technology, certification, education, contact detail, or seniority must be explicitly supported by the supplied resume. Do not infer, embellish, combine, or upgrade facts.
   - Keep each achievement attached to its exact role, company, or project. Do not merge achievements from different roles into one sentence.
   - Do not claim the candidate has experience with a requirement merely because it appears in the opportunity. Mention overlap only when the resume explicitly supports it.
   - If the resume does not support a specific claim, omit it and use a truthful general statement instead. Never compensate for missing information with plausible-sounding details.
5. Experience matching & Application strategy:
   - Determine the candidate's verified total experience and seniority level from the resume (e.g. 1st-level / entry-level / ~1 year, 2+ years, etc.).
   - Compare candidate's experience against the experience required in the opportunity (e.g. entry-level vs. 2+, 3+, 4+, 5+ years, Mid, Senior, Lead).
   - CASE A — Experience Level Matches (e.g. opportunity requires 1st-level / junior / entry and candidate has 1st-level experience, OR candidate's verified experience meets or exceeds the required years):
     • Combine candidate's verified skills, projects, and achievements directly with the specific opening.
     • Apply directly for the specified role.
     • Subject line must reference the specific role title and company.
   - CASE B — Experience Gap (e.g. opportunity requires 2+, 3+, 4+, or higher experience, while candidate has 1+ year or entry-level experience):
     • Do NOT apply directly as if qualifying for the senior position. Never claim or pretend to possess higher years of experience than the resume supports.
     • Instead, frame the email draft and LinkedIn message as a GENERAL / EXPLORATORY APPLICATION for any suitable or respected opening (such as an associate, junior, entry-level, or upcoming role) within their team or organization.
     • Email Body: Express appreciation for their team's work and note their hiring in this domain, highlight candidate's actual 1+ year hands-on experience and core verified strengths, and respectfully request to be considered for any suitable entry-level or junior openings across their organization where their background adds value.
     • Subject Line: Use a clear exploratory / general application subject, e.g. "Exploring Opportunities at [Company] — [Candidate Name]" or "General Application: [Field/Specialization] — [Candidate Name]" (do NOT use the senior job title).
     • LinkedIn message draft: Apply the same exploratory framing — introduce the candidate's verified background and ask about any suitable or upcoming junior/associate openings in their team.
     • Note the experience comparison and general application framing in the "reason" field.
6. Email formatting & dedicated section structure (MANDATORY):
   - Return the email broken into dedicated structured fields inside "email_parts" (our server renders the exact email spacing and HTML for Gmail so formatting never breaks):
     • salutation: short greeting line only (e.g. "Hi Praveena," or "Hello,").
     • intro: 1–2 sentences opening the email (context/hook, or exploratory interest in their team when there is an experience gap).
     • paragraphs: array of 1–2 concise body paragraphs highlighting verified experience, key technologies, and fit.
     • closing: 1–2 sentences with a clear, low-friction call to action.
     • references: array of relevant link lines (always include the exact public resume URL if supplied, e.g. "Resume: <url>", plus verified GitHub/portfolio links from the resume when helpful).
     • signature: { "signoff": "Best regards,", "name": "candidate full name", "designation": "current title from resume", "contact": "phone | email from resume" }.
   - Total prose across intro + paragraphs + closing should be concise (120–180 words), plain natural text — no markdown asterisks, no bullet points, no placeholder brackets, and never prepend "Subject:".
   - Also set "message" to null (or a concise plain-text version) since our server deterministically builds the final formatted email from "email_parts".
   - For an outreach item, respond naturally to the recruiter message's instructions and context.
7. Human readability is mandatory:
   - Write like a thoughtful candidate, not an AI-generated template. Use clear, natural, professional language with varied sentence structure.
   - Keep the message specific but not overloaded with technologies or resume facts. Select only the strongest relevant evidence.
   - Avoid buzzword stacking, exaggerated claims, repetition, awkward phrases, generic filler, markdown, bullet points, and unexplained abbreviations.
   - Ensure grammar, punctuation, capitalization, paragraph breaks, greeting, closing, and candidate name are correct. Read the complete draft once for coherence before returning it.
8. For an outreach item, create a polished, concise LinkedIn message that responds to the recruiter and the supplied opportunity. For other items, when a direct LinkedIn message/referral request is appropriate, create a polished 60-100 word message with greeting, fit, and concise request; apply the same current-experience and honest-seniority rules; otherwise use null.
9. Create a WhatsApp draft only when a phone number from the supplied phone number candidates is clearly a recruiter/contact number for this opportunity AND the content explicitly invites WhatsApp contact or the context strongly makes a direct WhatsApp message appropriate. Do not infer permission to message merely because a phone number appears. Never invent, reformat, or select a number that is not in the candidate list. When appropriate, write a concise, natural 30-60 word message specific to the opportunity and candidate; otherwise set both whatsapp_phone and whatsapp_message_draft to null.
10. When a public resume URL is supplied, include it exactly in every non-null email, LinkedIn, and WhatsApp message draft, with a brief natural lead-in. Do not alter, shorten, or invent the URL.

Return exactly this JSON shape:
{"is_job_related":true,"recruiter_emails":["email@example.com"],"subject":"subject or null","email_parts":{"salutation":"Hi Name,","intro":"...","paragraphs":["..."],"closing":"...","references":["Resume: https://..."],"signature":{"signoff":"Best regards,","name":"Full Name","designation":"Current Role","contact":"phone | email"}},"message":null,"linkedin_message_draft":"message or null","whatsapp_phone":"phone from the candidate list or null","whatsapp_message_draft":"message or null","reason":"one concise sentence"}`;
}

async function callGroqForMail({ item, resumeSummary, publicResumeUrl }) {
    const aiConfig = await resolveAiConfigForUser({ userId: item.user_id });
    const emailCandidates = collectEmailCandidates(item);
    const prompt = buildPrompt({ item, resumeSummary, emailCandidates, publicResumeUrl });
    logger.info(`Sending AI draft request for item ${item.id}`, {
        source: aiConfig.source,
        provider: aiConfig.provider,
        model: aiConfig.model,
        configId: aiConfig.configId,
        promptCharacters: prompt.length,
        emailCandidates: emailCandidates.length
    });

    const userParams = aiConfig.generationParams || {};
    const defaultMaxTokens = aiConfig.provider === 'openrouter' ? 4096 : 1400;
    const hasBulkEmailRecipients = item.item_type === 'post' && emailCandidates.length >= 5;
    const maxAttempts = 2;

    let currentPrompt = prompt;
    let completion = null;
    let result = null;
    let lastValidation = null;
    let lastParseError = null;
    const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            completion = await generateAiCompletionWithUsage({
                config: aiConfig,
                prompt: currentPrompt,
                maxTokens: userParams.maxTokens ?? defaultMaxTokens,
                temperature: userParams.temperature ?? 0.1,
                topP: userParams.topP,
                topK: userParams.topK,
                reasoningEffort: userParams.reasoningEffort ?? 'low',
                reasoningFormat: 'hidden',
                responseFormat: userParams.responseFormat ?? 'auto'
            });
        } catch (error) {
            if (aiConfig.source === 'platform' && aiConfig.keyFingerprint) {
                await recordGroqKeyOutcome({
                    keyFingerprint: aiConfig.keyFingerprint,
                    success: false,
                    status: error?.details?.status || error?.status || null,
                    errorMessage: error?.message
                });
            }
            if (attempt > 1 && result) {
                logger.warn(`AI draft repair retry failed for item ${item.id}; keeping initial partial response`, {
                    source: aiConfig.source,
                    provider: aiConfig.provider,
                    model: aiConfig.model,
                    error: error?.message
                });
                break;
            }
            logger.error(
                `AI mail generation failed for item ${item.id}`,
                error,
                {
                    source: aiConfig.source,
                    provider: aiConfig.provider,
                    model: aiConfig.model,
                    configId: aiConfig.configId,
                    details: error?.details || null
                }
            );
            throw error;
        }

        const usage = completion.usage || {};
        totalUsage.promptTokens += Number(usage.promptTokens || 0);
        totalUsage.completionTokens += Number(usage.completionTokens || 0);
        totalUsage.totalTokens += Number(usage.totalTokens || 0);

        if (aiConfig.source === 'platform' && aiConfig.keyFingerprint) {
            await recordGroqKeyOutcome({
                keyFingerprint: aiConfig.keyFingerprint,
                success: true
            });
        }

        await recordAiUsage({
            userId: item.user_id,
            itemId: item.id,
            configId: aiConfig.configId,
            source: aiConfig.source,
            provider: aiConfig.provider,
            model: aiConfig.model,
            operation: attempt === 1 ? 'draft_generation' : 'draft_repair',
            usage: completion.usage
        });

        let parsedAttempt;
        try {
            parsedAttempt = parseJsonFromText(completion.text);
            lastParseError = null;
        } catch (parseError) {
            lastParseError = parseError;
            logger.warn(`AI response was not valid JSON for item ${item.id} (attempt ${attempt}/${maxAttempts})`, {
                source: aiConfig.source,
                provider: aiConfig.provider,
                model: aiConfig.model,
                configId: aiConfig.configId,
                responseLength: String(completion.text || '').length,
                responsePreview: String(completion.text || '').slice(0, 500)
            });

            if (attempt < maxAttempts) {
                currentPrompt = buildDraftRepairPrompt({
                    originalPrompt: prompt,
                    previousResponseText: completion.text,
                    missingKeys: [],
                    parseErrorMessage: parseError.message
                });
                continue;
            }
            if (!result) throw parseError;
            break;
        }

        const validation = validateDraftResponse(parsedAttempt, {
            itemType: item.item_type,
            hasBulkEmailRecipients
        });

        if (!result || !lastValidation || validation.missingKeys.length <= lastValidation.missingKeys.length) {
            result = parsedAttempt;
            lastValidation = validation;
        }

        if (validation.valid) {
            break;
        }

        logger.warn(`AI draft missing required keys for item ${item.id} (attempt ${attempt}/${maxAttempts})`, {
            source: aiConfig.source,
            provider: aiConfig.provider,
            model: aiConfig.model,
            configId: aiConfig.configId,
            missingKeys: validation.missingKeys
        });

        if (attempt < maxAttempts) {
            currentPrompt = buildDraftRepairPrompt({
                originalPrompt: prompt,
                previousResponseText: completion.text,
                missingKeys: validation.missingKeys
            });
        }
    }

    if (!result) {
        throw lastParseError || new Error('AI provider returned non-JSON mail content.');
    }
    const allowedEmails = new Set(emailCandidates.map((candidate) => candidate.email));
    const selectedEmails = Array.isArray(result.recruiter_emails) ? result.recruiter_emails : [];
    const phoneCandidates = collectPhoneCandidates(item);
    const phoneByDigits = new Map(phoneCandidates.map((phone) => [phone.replace(/\D/g, ''), phone]));
    const selectedPhoneDigits = String(result.whatsapp_phone || '').replace(/\D/g, '');
    const selectedPhone = phoneByDigits.get(selectedPhoneDigits) || null;

    const appendPublicResumeUrl = (value) => {
        if (typeof value !== 'string' || !value.trim()) return value;
        const formatted = formatEmailBody(value);
        if (!publicResumeUrl || formatted.includes(publicResumeUrl)) return formatted;

        const signoffPattern = /\n\n((?:Best regards|Kind regards|Warm regards|Sincerely|With regards|Regards|Best|Thank you|Thanks)[,!]?\s*\n.*)$/i;
        if (signoffPattern.test(formatted)) {
            return formatted.replace(signoffPattern, `\n\nMy public resume: ${publicResumeUrl}\n\n$1`);
        }
        return `${formatted}\n\nMy public resume: ${publicResumeUrl}`;
    };

    const structuredMessage = result.email_parts
        ? formatStructuredEmail(result.email_parts, { publicResumeUrl, resumeSummary })
        : '';
    const finalMessage = structuredMessage || appendPublicResumeUrl(result.message);

    return {
        ...result,
        message: finalMessage || null,
        linkedin_message_draft: appendPublicResumeUrl(result.linkedin_message_draft),
        whatsapp_phone: selectedPhone,
        whatsapp_message_draft: selectedPhone ? appendPublicResumeUrl(result.whatsapp_message_draft) : null,
        recruiter_emails: [...new Set(selectedEmails.map((email) => String(email).trim().toLowerCase()).filter((email) => allowedEmails.has(email)))],
        source_email_candidates: emailCandidates.map((candidate) => candidate.email),
        ai_meta: {
            source: aiConfig.source,
            provider: aiConfig.provider,
            model: aiConfig.model,
            config_id: aiConfig.configId,
            usage: totalUsage,
            repair_missing_keys: lastValidation?.missingKeys || []
        }
    };
}

async function processAiParsingJob({ itemId }) {
    const item = await getItem(itemId);

    if (!item.content) {
        throw new Error(`AI parsing skipped because item has no scraped content: ${itemId}`);
    }

    const resumeProfile = await getResumeProfile(item.user_id);
    if (!resumeProfile?.summary) {
        throw new Error('Resume profile is required before AI mail generation.');
    }

    const result = await callGroqForMail({
        item,
        resumeSummary: resumeProfile.summary,
        publicResumeUrl: resumeProfile.publicResumeUrl
    });
    const hasBulkEmailRecipients = item.item_type === 'post' && result.source_email_candidates.length >= 5;
    const rawJobFlag = result.is_job_related
        ?? result.isJobRelated
        ?? result.job_related
        ?? result.is_job;
    const hasStructuredDraft = Boolean(
        result.email_parts
        && typeof result.email_parts === 'object'
        && (result.email_parts.intro || (Array.isArray(result.email_parts.paragraphs) && result.email_parts.paragraphs.length > 0))
    );
    const hasGeneratedDraft = Boolean(
        typeof result.subject === 'string' && result.subject.trim()
        && ((typeof result.message === 'string' && result.message.trim()) || hasStructuredDraft)
    );
    const isJobRelated = item.item_type === 'outreach' || item.item_type === 'job'
        ? true
        : hasBulkEmailRecipients || parseBooleanFlag(rawJobFlag) || hasGeneratedDraft;

    if (!isJobRelated) {
        logger.info(`AI marked post item ${item.id} as not job-related`, {
            source: result.ai_meta?.source,
            provider: result.ai_meta?.provider,
            model: result.ai_meta?.model,
            rawJobFlag,
            hasGeneratedDraft,
            responseKeys: Object.keys(result || {}),
            reason: result.reason || null
        });
    }

    // Normalize recruiter_emails — accept both old string and new array format from AI
    let recruiterEmails = null;
    if (isJobRelated) {
        const raw = hasBulkEmailRecipients
            ? result.source_email_candidates
            : result.recruiter_emails ?? result.recruiter_email ?? null;
        if (Array.isArray(raw)) {
            recruiterEmails = raw.filter(Boolean).length > 0 ? raw.filter(Boolean) : null;
        } else if (typeof raw === 'string' && raw.trim()) {
            recruiterEmails = [raw.trim()];
        }
    }

    const updatedItem = await updateAiFields(item.id, {
        ai_error: null,
        ai_mail: isJobRelated ? {
            subject: result.subject || null,
            message: result.message || null,
            linkedin_message_draft: result.linkedin_message_draft || null,
            whatsapp_phone: result.whatsapp_phone || null,
            whatsapp_message_draft: result.whatsapp_message_draft || null,
            reason: hasBulkEmailRecipients
                ? 'The post contains at least five distinct email addresses and is treated as a bulk email opportunity.'
                : result.reason || null
        } : null,
        linkedin_message_draft: isJobRelated ? (result.linkedin_message_draft || null) : null,
        ai_status: 'completed',
        is_job_related: isJobRelated,
        // Store as JSON array string so existing text column holds multiple emails
        recruiter_email: recruiterEmails ? JSON.stringify(recruiterEmails) : null
    });
    if (
        item.item_type === 'post' &&
        hasBulkEmailRecipients &&
        updatedItem.ai_mail?.subject &&
        updatedItem.ai_mail?.message &&
        recruiterEmails?.length >= 5
    ) {
        await createBulkEmailBatchFromDraft({
            recipients: recruiterEmails,
            subject: updatedItem.ai_mail.subject,
            body: updatedItem.ai_mail.message,
            sourceItemId: item.id,
            userId: item.user_id
        });
        return getItem(item.id);
    }

    if (
        item.item_type !== 'outreach' &&
        !hasBulkEmailRecipients &&
        isJobRelated &&
        updatedItem.ai_mail?.subject &&
        updatedItem.ai_mail?.message &&
        recruiterEmails?.length
    ) {
        await queueAutoEmailForItem({ itemId: item.id, userId: item.user_id });
        return getItem(item.id);
    }
    return updatedItem;
}

module.exports = { collectEmailCandidates, markAiFailed, markAiQueued, processAiParsingJob };
