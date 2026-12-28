const schemaStatements = [
    `CREATE TABLE IF NOT EXISTS linkerin_users (
        id CHAR(36) PRIMARY KEY,
        google_subject VARCHAR(255) NOT NULL UNIQUE,
        email VARCHAR(320) NOT NULL UNIQUE,
        name VARCHAR(255) NULL,
        picture_url TEXT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_items (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL,
        user_email VARCHAR(320) NOT NULL,
        source_url TEXT NOT NULL,
        source_url_hash CHAR(64) NOT NULL,
        item_type ENUM('job', 'post', 'outreach') NOT NULL,
        content JSON NULL,
        is_pending BOOLEAN NOT NULL DEFAULT TRUE,
        scrape_error TEXT NULL,
        author_name TEXT NULL,
        post_content MEDIUMTEXT NULL,
        job_title TEXT NULL,
        company_name TEXT NULL,
        location TEXT NULL,
        ai_status ENUM('idle', 'queued', 'completed', 'failed') NOT NULL DEFAULT 'idle',
        ai_error TEXT NULL,
        ai_mail JSON NULL,
        linkedin_message_draft TEXT NULL,
        is_job_related BOOLEAN NULL,
        recruiter_email TEXT NULL,
        ai_updated_at DATETIME(3) NULL,
        mail_sent BOOLEAN NOT NULL DEFAULT FALSE,
        mail_send_status ENUM('idle', 'queued', 'sent', 'failed') NOT NULL DEFAULT 'idle',
        mail_send_error TEXT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_linkerin_items_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE,
        UNIQUE KEY linkerin_items_user_source_url_idx (user_id, source_url_hash),
        KEY linkerin_items_user_created_at_idx (user_id, created_at DESC, id DESC),
        KEY linkerin_items_pending_idx (is_pending, created_at),
        KEY linkerin_items_ai_status_idx (ai_status, ai_updated_at)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_user_profiles (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL UNIQUE,
        user_email VARCHAR(320) NOT NULL,
        resume_summary JSON NOT NULL,
        public_resume_slug CHAR(36) NULL,
        resume_file_name TEXT NULL,
        resume_mime_type VARCHAR(255) NULL,
        auto_email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_linkerin_profiles_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE,
        UNIQUE KEY linkerin_profiles_public_resume_slug_idx (public_resume_slug)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_gmail_connections (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL UNIQUE,
        google_subject VARCHAR(255) NOT NULL,
        gmail_email VARCHAR(320) NOT NULL,
        encrypted_refresh_token TEXT NOT NULL,
        granted_scopes TEXT NOT NULL,
        connected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_linkerin_gmail_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS bulk_email_processor (
        id CHAR(36) PRIMARY KEY,
        batch_id CHAR(36) NOT NULL,
        user_id CHAR(36) NOT NULL,
        email_to TEXT NOT NULL,
        subject TEXT NULL,
        body_template MEDIUMTEXT NULL,
        column_values JSON NOT NULL,
        status ENUM('preparing', 'queued', 'sending', 'pause_requested', 'paused', 'sent', 'failed') NOT NULL DEFAULT 'preparing',
        error_message TEXT NULL,
        email_sent BOOLEAN NOT NULL DEFAULT FALSE,
        email_sent_at DATETIME(3) NULL,
        available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_bulk_email_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE,
        KEY bulk_email_batch_idx (batch_id, status, created_at),
        KEY bulk_email_user_idx (user_id, created_at DESC),
        KEY bulk_email_pending_idx (status, available_at, batch_id)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_email_send_limits (
        user_id CHAR(36) PRIMARY KEY,
        sent_on DATE NOT NULL,
        sent_count INT UNSIGNED NOT NULL DEFAULT 0,
        in_flight_count INT UNSIGNED NOT NULL DEFAULT 0,
        last_attempt_at DATETIME(3) NULL,
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_email_send_limits_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_user_ai_configs (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL,
        label VARCHAR(120) NOT NULL,
        provider ENUM('groq', 'openai', 'gemini', 'anthropic', 'openrouter', 'custom') NOT NULL,
        model VARCHAR(160) NOT NULL,
        base_url TEXT NULL,
        encrypted_api_key TEXT NOT NULL,
        key_hint VARCHAR(32) NOT NULL,
        key_fingerprint CHAR(64) NOT NULL,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        generation_params JSON NULL,
        consent_accepted BOOLEAN NOT NULL DEFAULT FALSE,
        consent_version VARCHAR(32) NOT NULL DEFAULT 'v1',
        consent_accepted_at DATETIME(3) NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_user_ai_configs_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE,
        UNIQUE KEY user_ai_configs_unique_idx (user_id, provider, model, key_fingerprint),
        KEY user_ai_configs_user_default_idx (user_id, is_default, updated_at DESC)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_ai_usage_logs (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL,
        item_id CHAR(36) NULL,
        config_id CHAR(36) NULL,
        source ENUM('platform', 'byok') NOT NULL DEFAULT 'platform',
        provider VARCHAR(32) NOT NULL,
        model VARCHAR(160) NOT NULL,
        operation VARCHAR(64) NOT NULL DEFAULT 'draft_generation',
        prompt_tokens INT UNSIGNED NOT NULL DEFAULT 0,
        completion_tokens INT UNSIGNED NOT NULL DEFAULT 0,
        total_tokens INT UNSIGNED NOT NULL DEFAULT 0,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        CONSTRAINT fk_ai_usage_logs_user FOREIGN KEY (user_id) REFERENCES linkerin_users(id) ON DELETE CASCADE,
        CONSTRAINT fk_ai_usage_logs_item FOREIGN KEY (item_id) REFERENCES linkerin_items(id) ON DELETE SET NULL,
        CONSTRAINT fk_ai_usage_logs_config FOREIGN KEY (config_id) REFERENCES linkerin_user_ai_configs(id) ON DELETE SET NULL,
        KEY ai_usage_logs_user_created_idx (user_id, created_at DESC),
        KEY ai_usage_logs_user_source_idx (user_id, source, created_at DESC)
    )`,
    `CREATE TABLE IF NOT EXISTS linkerin_groq_key_stats (
        key_fingerprint CHAR(64) PRIMARY KEY,
        key_hint VARCHAR(32) NOT NULL,
        account_index INT UNSIGNED NOT NULL,
        request_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
        success_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
        error_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
        cooldown_until DATETIME(3) NULL,
        last_used_at DATETIME(3) NULL,
        last_error_at DATETIME(3) NULL,
        last_error_message TEXT NULL,
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        KEY groq_key_stats_load_idx (request_count ASC, last_used_at ASC)
    )`,
];

const columnMigrations = {
    linkerin_items: {
        linkedin_message_draft: 'TEXT NULL',
        mail_send_status: "ENUM('idle', 'queued', 'sent', 'failed') NOT NULL DEFAULT 'idle'",
        mail_send_error: 'TEXT NULL'
    },
    linkerin_user_profiles: {
        auto_email_enabled: 'BOOLEAN NOT NULL DEFAULT FALSE',
        public_resume_slug: 'CHAR(36) NULL'
    },
    bulk_email_processor: {
        available_at: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)'
    },
    linkerin_user_ai_configs: {
        generation_params: 'JSON NULL'
    }
};

module.exports = { columnMigrations, schemaStatements };
