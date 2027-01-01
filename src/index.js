const app = require('./app');
const env = require('./config/env');
const logger = require('./utils/logger');
const { initializeDatabase } = require('./config/database');
const { startAiWorker } = require('./workers/ai.worker');
const { startWorker: startScrapeWorker } = require('./workers/scrape.worker');
const { startGmailWorker } = require('./workers/gmail.worker');
const { startBulkEmailWorker } = require('./workers/bulk-email.worker');
const { startGoogleFormWorker } = require('./workers/google-form.worker');

process.on('uncaughtException', (err) => {
    logger.error('CRITICAL: Uncaught exception in LinkerIn backend', err);
});

process.on('unhandledRejection', (reason) => {
    logger.error('CRITICAL: Unhandled rejection in LinkerIn backend', reason);
});

async function startBackgroundWorkers() {
    if (env.enableScrapeWorker) {
        startScrapeWorker().catch((error) => {
            logger.error('Unable to start LinkedIn scrape worker', error);
        });
    } else {
        logger.info('Scrape worker disabled (set ENABLE_SCRAPE_WORKER=true to enable)');
    }

    if (env.enableAiWorker) {
        startAiWorker().catch((error) => {
            logger.error('Unable to start Groq AI parsing worker', error);
        });
    } else {
        logger.info('AI worker disabled (set ENABLE_AI_WORKER=true to enable)');
    }

    if (env.enableGmailWorker) {
        startGmailWorker().catch((error) => {
            logger.error('Unable to start Gmail send worker', error);
        });
    } else {
        logger.info('Gmail send worker disabled (set ENABLE_GMAIL_WORKER=true to enable)');
    }

    if (env.enableBulkEmailWorker) {
        startBulkEmailWorker().catch((error) => {
            logger.error('Unable to start bulk email worker', error);
        });
    } else {
        logger.info('Bulk email worker disabled (set ENABLE_BULK_EMAIL_WORKER=true to enable)');
    }

    if (env.enableFormWorker) {
        startGoogleFormWorker().catch((error) => {
            logger.error('Unable to start Google Form worker', error);
        });
    } else {
        logger.info('Google Form worker disabled (set ENABLE_FORM_WORKER=true to enable)');
    }
}

async function start() {
    await initializeDatabase();
    app.listen(env.port, () => {
        logger.info(`LinkerIn backend running on http://localhost:${env.port}`);
        startBackgroundWorkers();
    });
}

start().catch((error) => {
    logger.error('Unable to initialize MySQL database', error);
    process.exit(1);
});
