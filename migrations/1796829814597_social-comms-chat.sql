-- Up Migration

-- 1. Create Enums for Social Comms
CREATE TYPE social_channel_type AS ENUM ('operator', 'global', 'barangay');
CREATE TYPE social_message_type AS ENUM ('text', 'system_alert');

-- 2. Create the Channels Table (The Lounges)
CREATE TABLE social_channel (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL, -- e.g., "Angkas Lounge"
    type social_channel_type NOT NULL DEFAULT 'operator',
    operator_name VARCHAR(50), -- maps to service_provider enum ('angkas', 'move_it', etc)
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    
    -- Ensure only one lounge per operator type
    CONSTRAINT uq_social_channel_operator UNIQUE (type, operator_name)
);

-- 3. Create the Participants Table (Who is in the lounge)
CREATE TABLE social_participant (
    channel_id UUID NOT NULL REFERENCES social_channel(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at TIMESTAMPTZ,
    
    PRIMARY KEY (channel_id, user_id)
);

-- 4. Create the Messages Table (The Chat History)
CREATE TABLE social_message (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    channel_id UUID NOT NULL REFERENCES social_channel(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    type social_message_type NOT NULL DEFAULT 'text',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. Create Performance Indexes
-- Fast lookup for an operator's lounge
CREATE INDEX idx_social_channel_operator ON social_channel(operator_name) WHERE type = 'operator';

-- Fast lookup for a user's active lounges
CREATE INDEX idx_social_participant_user ON social_participant(user_id) WHERE left_at IS NULL;

-- Fast chat pagination (newest first)
CREATE INDEX idx_social_message_channel ON social_message(channel_id, created_at DESC);

-- 6. Seed Initial Lounges
INSERT INTO social_channel (name, type, operator_name) VALUES
('Angkas Lounge', 'operator', 'angkas'),
('Joyride Lounge', 'operator', 'joyride'),
('MoveIt Lounge', 'operator', 'move_it');


-- Down Migration

-- 1. Drop Tables (Cascades will handle foreign keys, but order matters)
DROP TABLE IF EXISTS social_message CASCADE;
DROP TABLE IF EXISTS social_participant CASCADE;
DROP TABLE IF EXISTS social_channel CASCADE;

-- 2. Drop Enums
DROP TYPE IF EXISTS social_message_type;
DROP TYPE IF EXISTS social_channel_type;