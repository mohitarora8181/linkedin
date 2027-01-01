require('dotenv').config();

const isServerless = Boolean(process.env.VERCEL);

function parseCommaSeparatedKeys(...values) {
    const seen = new Set();
    const keys = [];
    for (const raw of values) {
        for (const part of String(raw || '').split(',')) {
            const trimmed = part.trim();
            if (trimmed && !seen.has(trimmed)) {
                seen.add(trimmed);
                keys.push(trimmed);
            }
        }
    }
    return keys;
}

const groqApiKeys = parseCommaSeparatedKeys(process.env.GROQ_API_KEYS, process.env.GROQ_API_KEY);

const env = {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: process.env.PORT || 3000,
    corsAllowedOrigins: [...new Set([
        ...(process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:8081,http://localhost:19006,http://localhost:3000').split(','),
        'https://linkerin.toopsy.app'
    ].map((value) => value.trim().replace(/\/$/, '')).filter(Boolean))],
    publicWebUrl: (process.env.PUBLIC_WEB_URL || 'https://linkerin.toopsy.app').replace(/\/+$/, ''),
    rabbitMqExchange: process.env.RABBITMQ_EXCHANGE || 'linkerin.scrape',
    rabbitMqQueue: process.env.RABBITMQ_QUEUE || 'linkerin.scrape.jobs',
    rabbitMqAiQueue: process.env.RABBITMQ_AI_QUEUE || 'groq_ai_parsing',
    rabbitMqGmailQueue: process.env.RABBITMQ_GMAIL_QUEUE || 'linkerin.gmail.send',
    rabbitMqBulkEmailQueue: process.env.RABBITMQ_BULK_EMAIL_QUEUE || 'bulk_email_processor',
    rabbitMqFormQueue: process.env.RABBITMQ_FORM_QUEUE || 'linkerin.google_form.submit',
    rabbitMqUrl: process.env.RABBITMQ_URL,
    redisUrl: process.env.REDIS_URL || '',
    mysqlHost: process.env.MYSQL_HOST,
    mysqlPort: parseInt(process.env.MYSQL_PORT || '3306', 10),
    mysqlDatabase: process.env.MYSQL_DATABASE,
    mysqlUser: process.env.MYSQL_USER,
    mysqlPassword: process.env.MYSQL_PASSWORD,
    mysqlSsl: process.env.MYSQL_SSL === 'true',
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: process.env.GOOGLE_REDIRECT_URI,
    googleGmailRedirectUri: process.env.GOOGLE_GMAIL_REDIRECT_URI,
    googleOauthSuccessUrl: process.env.GOOGLE_OAUTH_SUCCESS_URL,
    googleOauthWebSuccessUrls: (process.env.GOOGLE_OAUTH_WEB_SUCCESS_URLS || '').split(',').map((value) => value.trim()).filter(Boolean),
    gmailTokenEncryptionKey: process.env.GMAIL_TOKEN_ENCRYPTION_KEY,
    jwtSecret: process.env.JWT_SECRET,
    groqApiKey: groqApiKeys[0] || '',
    groqApiKeys,
    groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    geminiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
    scrapeConcurrency: parseInt(process.env.SCRAPE_CONCURRENCY || '3', 10),
    aiConsumerIntervalMs: Math.max(0, parseInt(process.env.AI_CONSUMER_INTERVAL_MS || '5000', 10) || 0),
    enableScrapeWorker: !isServerless && process.env.ENABLE_SCRAPE_WORKER !== 'false',
    enableAiWorker: !isServerless && process.env.ENABLE_AI_WORKER !== 'false',
    enableGmailWorker: !isServerless && process.env.ENABLE_GMAIL_WORKER !== 'false',
    enableBulkEmailWorker: !isServerless && process.env.ENABLE_BULK_EMAIL_WORKER !== 'false',
    enableFormWorker: !isServerless && process.env.ENABLE_FORM_WORKER !== 'false'
};

function validateEnv() {
    const required = [
        'RABBITMQ_URL',
        'MYSQL_HOST',
        'MYSQL_DATABASE',
        'MYSQL_USER',
        'MYSQL_PASSWORD',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_REDIRECT_URI',
        'GOOGLE_GMAIL_REDIRECT_URI',
        'GMAIL_TOKEN_ENCRYPTION_KEY',
        'JWT_SECRET',
        'GEMINI_API_KEY'
    ];

    const missing = required.filter((key) => !process.env[key]);
    if (groqApiKeys.length === 0) {
        missing.push('GROQ_API_KEYS (or GROQ_API_KEY)');
    }
    if (missing.length > 0) {
        console.error(`[env:error] Missing required environment variables: ${missing.join(', ')}`);
    }
}

validateEnv();

module.exports = env;
