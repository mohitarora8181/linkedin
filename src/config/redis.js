const { createClient } = require('redis');
const { redisUrl } = require('./env');
const logger = require('../utils/logger');

let client = null;
let connectPromise = null;

async function getRedisClient() {
    if (!redisUrl) return null;

    if (client && client.isReady) {
        return client;
    }

    if (connectPromise) {
        return connectPromise;
    }

    const nextClient = createClient({ url: redisUrl });
    nextClient.on('error', (err) => {
        logger.warn('Redis client error', { error: err?.message });
    });
    nextClient.on('reconnecting', () => {
        logger.info('Redis client reconnecting...');
    });

    connectPromise = nextClient.connect()
        .then(() => {
            client = nextClient;
            logger.info('Connected to Redis');
            return client;
        })
        .catch((err) => {
            logger.warn('Failed to connect to Redis; falling back to in-memory state', { error: err?.message });
            client = null;
            return null;
        })
        .finally(() => {
            connectPromise = null;
        });

    return connectPromise;
}

module.exports = { getRedisClient };
