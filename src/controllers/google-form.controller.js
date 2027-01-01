const { queueGoogleFormSubmission } = require('../services/google-form.service');

async function submitFormItem(req, res, next) {
    try {
        const result = await queueGoogleFormSubmission({
            itemId: req.params.id,
            userId: req.user.id
        });
        return res.status(result.alreadySubmitted ? 200 : 202).json({
            success: true,
            ...result
        });
    } catch (err) {
        return next(err);
    }
}

module.exports = { submitFormItem };
