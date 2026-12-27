const { Router } = require('express');
const { repushAi, repushAiBulk } = require('../controllers/admin.controller');
const { requireUser } = require('../middleware/auth');

const router = Router();

router.post('/repush-ai', requireUser, repushAi);
router.post('/repush-ai/bulk', requireUser, repushAiBulk);

module.exports = router;
