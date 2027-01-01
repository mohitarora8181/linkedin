const { rabbitMqFormQueue } = require('../config/env');
const { createChannel, onReconnect } = require('../config/rabbitmq');
const { initializeDatabase } = require('../config/database');
const { markFormSubmitFailed, submitGoogleFormForItem } = require('../services/google-form.service');
const logger = require('../utils/logger');

let workerChannel = null;

async function handleMessage(channel, message) {
    if (!message) return;

    let job = null;
    try {
        job = JSON.parse(message.content.toString('utf8'));
        logger.info('Processing Google Form submission job', { job });

        if (!job.itemId || !job.userId) {
            throw new Error('Google Form queue message is missing itemId or userId');
        }

        await submitGoogleFormForItem({ itemId: job.itemId, userId: job.userId });
        channel.ack(message);
    } catch (error) {
        logger.error('Failed to submit Google Form', error, { job });
        if (job?.itemId && job?.userId) {
            try {
                await markFormSubmitFailed({
                    itemId: job.itemId,
                    userId: job.userId,
                    errorMessage: error.message || 'Google Form submission failed.'
                });
                channel.ack(message);
            } catch (dbError) {
                logger.error('Failed to persist Google Form failure; requeueing', dbError, { itemId: job.itemId });
                channel.nack(message, false, true);
            }
        } else {
            channel.ack(message);
        }
    }
}

async function startGoogleFormWorker() {
    try {
        await initializeDatabase();
        workerChannel = await createChannel(rabbitMqFormQueue);
        await workerChannel.prefetch(1);
        await workerChannel.consume(rabbitMqFormQueue, (message) => handleMessage(workerChannel, message), { noAck: false });
        logger.info(`Google Form worker consuming queue: ${rabbitMqFormQueue}`);
        return workerChannel;
    } catch (error) {
        logger.error('Unable to start Google Form worker', error);
        workerChannel = null;
        throw error;
    }
}

onReconnect(async () => {
    logger.info('RabbitMQ connection restored, restarting Google Form worker...');
    await startGoogleFormWorker();
});

if (require.main === module) {
    startGoogleFormWorker().catch((error) => {
        logger.error('Process startup error in Google Form worker', error);
        process.exit(1);
    });
}

module.exports = { startGoogleFormWorker };
