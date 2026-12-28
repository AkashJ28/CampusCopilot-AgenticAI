-- =====================================================
-- MESSAGING CHANNELS INTEGRATION MIGRATION
-- Supports Telegram, WhatsApp, and Microsoft Teams
-- =====================================================

CREATE TABLE IF NOT EXISTS UserChannels (
    channel_id          SERIAL        PRIMARY KEY,
    user_id             INT           NOT NULL,
    platform            VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
    external_user_id    VARCHAR(255)  NOT NULL,
    external_username   VARCHAR(255),
    is_active           BOOLEAN       NOT NULL DEFAULT TRUE,
    linked_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    last_interaction_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE,
    UNIQUE (platform, external_user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_channels_user_id
    ON UserChannels(user_id);

CREATE INDEX IF NOT EXISTS idx_user_channels_lookup
    ON UserChannels(platform, external_user_id)
    WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS ChannelLinkTokens (
    token_id    SERIAL        PRIMARY KEY,
    user_id     INT           NOT NULL,
    platform    VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
    token_hash  VARCHAR(128)  NOT NULL UNIQUE,
    expires_at  TIMESTAMPTZ   NOT NULL,
    used_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_hash
    ON ChannelLinkTokens(token_hash)
    WHERE used_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_user_platform
    ON ChannelLinkTokens(user_id, platform)
    WHERE used_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channel_link_tokens_expires_at
    ON ChannelLinkTokens(expires_at);

CREATE TABLE IF NOT EXISTS ProcessedWebhookUpdates (
    platform    VARCHAR(32)   NOT NULL CHECK (platform IN ('telegram', 'whatsapp', 'teams')),
    update_id   BIGINT        NOT NULL,
    received_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (platform, update_id)
);

CREATE INDEX IF NOT EXISTS idx_processed_webhook_updates_received_at
    ON ProcessedWebhookUpdates(received_at);
