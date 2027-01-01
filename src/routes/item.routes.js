const { Router } = require('express');
const { sendGmailItem } = require('../controllers/gmail.controller');
const { submitFormItem } = require('../controllers/google-form.controller');
const { createItem, createOutreach, getItem, getItemCounts, listItems, markItemSent, repushItem } = require('../controllers/item.controller');
const { requireUser } = require('../middleware/auth');

const router = Router();

router.post('/outreach', requireUser, createOutreach);
router.get('/items', requireUser, listItems);
router.post('/items', requireUser, createItem);
router.get('/items/counts', requireUser, getItemCounts);
router.get('/items/:id', requireUser, getItem);
router.patch('/items/:id/sent', requireUser, markItemSent);
router.post('/items/:id/sent', requireUser, markItemSent);
router.post('/items/:id/repush', requireUser, repushItem);
router.post('/items/:id/send-mail', requireUser, sendGmailItem);
router.post('/items/:id/submit-form', requireUser, submitFormItem);

module.exports = router;
