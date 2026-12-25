const { Router } = require('express');
const {
    createAiConfig,
    deleteAiConfig,
    getAiConfigPolicy,
    getAiUsage,
    listAiConfigs,
    setDefaultAiConfig,
    updateAiConfig,
    usePlatformDefault
} = require('../controllers/ai-config.controller');
const { requireUser } = require('../middleware/auth');

const router = Router();

router.get('/profile/ai-configs/policy', requireUser, getAiConfigPolicy);
router.get('/profile/ai-configs', requireUser, listAiConfigs);
router.get('/profile/ai-usage', requireUser, getAiUsage);
router.post('/profile/ai-configs', requireUser, createAiConfig);
router.post('/profile/ai-configs/use-platform-default', requireUser, usePlatformDefault);
router.patch('/profile/ai-configs/:id', requireUser, updateAiConfig);
router.patch('/profile/ai-configs/:id/default', requireUser, setDefaultAiConfig);
router.delete('/profile/ai-configs/:id', requireUser, deleteAiConfig);

module.exports = router;
