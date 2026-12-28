const { aiConsumerIntervalMs, rabbitMqAiQueue } = require('../config/env');
const { createChannel, onReconnect } = require('../config/rabbitmq');
const { markAiFailed, processAiParsingJob } = require('../services/ai.service');
const { publishAiParsingJob } = require('../services/queue.service');
const { initializeDatabase } = require('../config/database');
const logger = require('../utils/logger');

const MAX_RATE_LIMIT_RETRIES = Math.max(1, parseInt(process.env.AI_RATE_LIMIT_MAX_RETRIES || '5', 10) || 5);

let workerChannel = null;
let isConsuming = false;
let lastJobCompletedAt = 0;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(error) {
    const status = Number(error?.details?.status ?? error?.status ?? 0);
    if (status === 429) return true;
    const combined = `${error?.message || ''} ${error?.details?.rawError || ''}`;
    return /rate\s*limit|too many requests|quota exceeded|tokens per minute|requests per minute|\b429\b/i.test(combined);
}

async function waitForConsumerRateLimit() {
    if (!aiConsumerIntervalMs || lastJobCompletedAt === 0) return;
    const elapsed = Date.now() - lastJobCompletedAt;
    const remaining = aiConsumerIntervalMs - elapsed;
    if (remaining > 0) {
        logger.info(`Throttling AI consumer for ${remaining}ms to respect rate limit`, {
            intervalMs: aiConsumerIntervalMs
        });
        await delay(remaining);
    }
}

async function handleMessage(channel, message) {
    if (!message) return;

    let job = null;
    try {
        job = JSON.parse(message.content.toString('utf8'));
        logger.info('Processing Groq AI parsing job', { job });

        if (!job.itemId) {
            throw new Error('AI queue message is missing itemId');
        }

        await waitForConsumerRateLimit();
        await processAiParsingJob({ itemId: job.itemId });
        lastJobCompletedAt = Date.now();
        channel.ack(message);
        logger.info(`Successfully completed AI parsing job for item ${job.itemId}`);
    } catch (error) {
        lastJobCompletedAt = Date.now();
        const retryCount = Number(job?.retryCount || 0);

        if (job?.itemId && isRateLimitError(error) && retryCount < MAX_RATE_LIMIT_RETRIES) {
            const nextRetryCount = retryCount + 1;
            logger.warn(`Rate limit hit for item ${job.itemId}; repushing to AI queue (${nextRetryCount}/${MAX_RATE_LIMIT_RETRIES})`, {
                itemId: job.itemId,
                error: error?.message,
                nextRetryCount
            });
            try {
                await publishAiParsingJob({
                    ...job,
                    retryCount: nextRetryCount
                });
                channel.ack(message);
                return;
            } catch (republishError) {
                logger.error(`Failed to repush rate-limited item ${job.itemId}; falling back to markAiFailed`, republishError, {
                    itemId: job.itemId
                });
            }
        }

        logger.error('Failed to process Groq AI parsing job', error, { job });

        if (job?.itemId) {
            try {
                await markAiFailed({ 
                    itemId: job.itemId, 
                    errorMessage: error.message || 'AI parsing failed' 
                });
                // Successfully updated database, acknowledge message
                channel.ack(message);
            } catch (updateError) {
                logger.error('Failed to mark AI parsing as failed in database, nacking with requeue', updateError, { itemId: job.itemId });
                // Requeue message to retry later when DB/network is up
                channel.nack(message, false, true);
            }
        } else {
            // Malformed message with no itemId - ack it to prevent infinite queue loops
            channel.ack(message);
        }
    }
}

async function startAiWorker() {
    try {
        await initializeDatabase();
        logger.info('Initializing AI worker channel...');
        isConsuming = false;

        workerChannel = await createChannel(rabbitMqAiQueue);
        await workerChannel.prefetch(1);
        
        await workerChannel.consume(rabbitMqAiQueue, (message) => handleMessage(workerChannel, message), { noAck: false });
        isConsuming = true;

        logger.info(`Groq AI parsing worker consuming queue: ${rabbitMqAiQueue}`);
        return workerChannel;
    } catch (error) {
        logger.error('Unable to start Groq AI parsing worker', error);
        workerChannel = null;
        isConsuming = false;
        throw error;
    }
}

// Automatically restart worker when connection is restored
onReconnect(async () => {
    logger.info('RabbitMQ connection restored, restarting AI worker...');
    await startAiWorker();
});

if (require.main === module) {
    process.on('uncaughtException', (err) => {
        logger.error('CRITICAL: AI worker uncaught exception', err);
    });

    process.on('unhandledRejection', (reason) => {
        logger.error('CRITICAL: AI worker unhandled rejection', reason);
    });

    startAiWorker().catch((error) => {
        logger.error('Process startup error in AI worker', error);
        process.exit(1);
    });
}

module.exports = { startAiWorker };
