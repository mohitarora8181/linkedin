const { queueGoogleFormSubmission, updateAutoFormSubmitSetting } = require('../services/google-form.service');

async function submitFormItem(req, res, next) {
    try {
        const result = await queueGoogleFormSubmission({
            itemId: req.params.id,
            userId: req.user.id,
            auto: false
        });
        return res.status(result.alreadySubmitted ? 200 : 202).json({
            success: true,
            ...result
        });
    } catch (err) {
        return next(err);
    }
}

async function setAutoFormSubmit(req, res, next) {
    try {
        const enabled = await updateAutoFormSubmitSetting({
            enabled: req.body?.enabled,
            userId: req.user.id
        });
        return res.json({ success: true, enabled });
    } catch (err) {
        return next(err);
    }
}

module.exports = { setAutoFormSubmit, submitFormItem };
