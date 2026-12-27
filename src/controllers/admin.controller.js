const { getDatabase } = require('../config/database');
const { queueAiParsing } = require('../services/ai-queue.service');
const { mapItem } = require('../utils/database');
const logger = require('../utils/logger');

async function repushAi(req, res, next) {
    const itemId = req.body?.itemId || req.query?.itemId;

    if (!itemId) {
        return res.status(400).json({
            success: false,
            message: 'itemId is required in request body or query parameter'
        });
    }

    try {
        const [rows] = await getDatabase().execute('SELECT id, item_type, user_id FROM linkerin_items WHERE id = ? AND user_id = ?', [itemId, req.user.id]);
        const item = rows[0];

        if (!item) {
            return res.status(404).json({
                success: false,
                message: `Item with ID ${itemId} not found`
            });
        }

        logger.info(`Manually repushing item ${itemId} to AI parsing queue`);
        await queueAiParsing(item);
        const [updatedRows] = await getDatabase().execute('SELECT * FROM linkerin_items WHERE id = ?', [itemId]);

        return res.json({
            success: true,
            item: mapItem(updatedRows[0]),
            message: `Successfully queued AI parsing job for item ${itemId}`
        });
    } catch (err) {
        logger.error(`Failed to manually repush item ${itemId} to AI queue`, err);
        next(err);
    }
}

const MAX_BULK_REPUSH_ITEMS = 100;

async function repushAiBulk(req, res, next) {
    const rawIds = req.body?.itemIds;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
        return res.status(400).json({
            success: false,
            message: 'itemIds must be a non-empty array of item IDs'
        });
    }

    const itemIds = [...new Set(rawIds.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, MAX_BULK_REPUSH_ITEMS);
    if (itemIds.length === 0) {
        return res.status(400).json({
            success: false,
            message: 'No valid item IDs were provided'
        });
    }

    try {
        const placeholders = itemIds.map(() => '?').join(', ');
        const [rows] = await getDatabase().execute(
            `SELECT id, item_type, user_id
             FROM linkerin_items
             WHERE user_id = ?
               AND is_pending = FALSE
               AND scrape_error IS NULL
               AND id IN (${placeholders})`,
            [req.user.id, ...itemIds]
        );

        const queuedIds = [];
        for (const item of rows) {
            await queueAiParsing(item);
            queuedIds.push(item.id);
        }

        let items = [];
        if (queuedIds.length > 0) {
            const queuedPlaceholders = queuedIds.map(() => '?').join(', ');
            const [updatedRows] = await getDatabase().execute(
                `SELECT * FROM linkerin_items WHERE user_id = ? AND id IN (${queuedPlaceholders})`,
                [req.user.id, ...queuedIds]
            );
            items = updatedRows.map(mapItem);
        }

        logger.info(`Bulk repushed ${queuedIds.length} items to AI parsing queue`, {
            userId: req.user.id,
            requestedCount: itemIds.length,
            queuedCount: queuedIds.length
        });

        return res.status(202).json({
            success: true,
            queuedCount: queuedIds.length,
            skippedCount: itemIds.length - queuedIds.length,
            items,
            message: `Queued ${queuedIds.length} item(s) for AI retry.`
        });
    } catch (err) {
        logger.error('Failed to bulk repush items to AI queue', err, { userId: req.user.id });
        next(err);
    }
}

module.exports = { repushAi, repushAiBulk };
