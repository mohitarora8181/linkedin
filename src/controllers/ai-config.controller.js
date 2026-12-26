const { SUPPORTED_PROVIDERS } = require('../services/ai-provider.service');
const { getUserAiUsageSummary } = require('../services/ai-usage.service');
const {
    BYOK_CONSENT_POLICY,
    createUserAiConfig,
    deleteUserAiConfig,
    listUserAiConfigs,
    setDefaultUserAiConfig,
    updateUserAiConfig,
    usePlatformDefaultAiConfig
} = require('../services/ai-config.service');

async function getAiConfigPolicy(req, res) {
    return res.json({
        success: true,
        policy: BYOK_CONSENT_POLICY,
        providers: SUPPORTED_PROVIDERS
    });
}

async function listAiConfigs(req, res, next) {
    try {
        const result = await listUserAiConfigs({ userId: req.user.id });
        return res.json({
            success: true,
            policyVersion: BYOK_CONSENT_POLICY.version,
            ...result
        });
    } catch (err) {
        return next(err);
    }
}

async function createAiConfig(req, res, next) {
    try {
        const config = await createUserAiConfig({
            userId: req.user.id,
            label: req.body?.label,
            provider: req.body?.provider,
            model: req.body?.model,
            apiKey: req.body?.apiKey,
            baseUrl: req.body?.baseUrl,
            generationParams: req.body?.generationParams,
            setAsDefault: req.body?.setAsDefault,
            consentAccepted: req.body?.consentAccepted
        });
        const state = await listUserAiConfigs({ userId: req.user.id });
        return res.status(201).json({
            success: true,
            config,
            ...state
        });
    } catch (err) {
        return next(err);
    }
}

async function updateAiConfig(req, res, next) {
    try {
        const config = await updateUserAiConfig({
            userId: req.user.id,
            configId: req.params.id,
            label: req.body?.label,
            model: req.body?.model,
            baseUrl: req.body?.baseUrl,
            apiKey: req.body?.apiKey,
            generationParams: req.body?.generationParams,
            isDefault: req.body?.isDefault
        });
        const state = await listUserAiConfigs({ userId: req.user.id });
        return res.json({
            success: true,
            config,
            ...state
        });
    } catch (err) {
        return next(err);
    }
}

async function setDefaultAiConfig(req, res, next) {
    try {
        const state = await setDefaultUserAiConfig({
            userId: req.user.id,
            configId: req.params.id
        });
        return res.json({
            success: true,
            ...state
        });
    } catch (err) {
        return next(err);
    }
}

async function usePlatformDefault(req, res, next) {
    try {
        const state = await usePlatformDefaultAiConfig({ userId: req.user.id });
        return res.json({
            success: true,
            ...state
        });
    } catch (err) {
        return next(err);
    }
}

async function deleteAiConfig(req, res, next) {
    try {
        const state = await deleteUserAiConfig({
            userId: req.user.id,
            configId: req.params.id
        });
        return res.json({
            success: true,
            ...state
        });
    } catch (err) {
        return next(err);
    }
}

async function getAiUsage(req, res, next) {
    try {
        const summary = await getUserAiUsageSummary({
            userId: req.user.id,
            days: req.query.days
        });
        return res.json({
            success: true,
            ...summary
        });
    } catch (err) {
        return next(err);
    }
}

module.exports = {
    createAiConfig,
    deleteAiConfig,
    getAiConfigPolicy,
    getAiUsage,
    listAiConfigs,
    setDefaultAiConfig,
    updateAiConfig,
    usePlatformDefault
};
