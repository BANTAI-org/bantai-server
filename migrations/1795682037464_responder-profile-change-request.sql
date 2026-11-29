-- 1795682037464_responder-profile-change-request.sql
-- 022: CC-validated profile change requests for responders
-- Up Migration
--
-- WHY: responders are dispatched to real incidents and make on-scene safety
-- calls. Their identity fields must not be self-served — a fake name
-- ("sasuke") or impersonated call sign undermines caller trust, dispatch
-- routing, and post-incident reporting. Every gated change is a REQUEST that
-- only an admin of the responder's OWN command center can approve.
--
-- GATED:
--   user_account: f_name, l_name, m_name, email, m_number, avatar_url
--   r_profile   : call_sign, rank, unit
--
-- NEVER GATED (would break dispatch or has its own flow):
--   availability, last_active_at, last_known_location, shift_ends_at
--   password_hash    -> account_action_token (purpose='password_reset')
--   account_status   -> audit_action (012/013)
--   role, command_center_id, agency -> structural (transfer), not a correction
--
-- FLOW: responder submits -> CC admin approves/rejects, or responder cancels.
-- On approval, the actual UPDATE runs in the SAME transaction as the status
-- change, so 'approved' and 'applied' cannot disagree.
--
-- APP-LAYER DUTY: block direct UPDATEs to the gated columns on user_account /
-- r_profile for responders. The DB can't do this without revoking UPDATE,
-- which would break admin tooling.
--
-- Enum caveat: audit_action / notification_type_enum values added here are
-- only used inside trigger BODIES (evaluated at runtime, not DDL), so no split
-- migration is needed.

CREATE TYPE profile_change_status AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'SUBMIT_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'APPROVE_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'REJECT_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'CANCEL_PROFILE_CHANGE_REQUEST';
ALTER TYPE notification_type_enum ADD VALUE IF NOT EXISTS 'profile_change_result';

-- Shape validator (used by CHECK; must be IMMUTABLE).
-- Mirrors 001's chck_m_number_format and 003's name regexes so obviously
-- invalid requests never reach the CC admin's queue.
-- Enum membership of 'rank' is NOT checked here (needs pg_enum); done in the
-- BEFORE trigger instead.
CREATE OR REPLACE FUNCTION is_valid_profile_change(j jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN j IS NULL OR jsonb_typeof(j) <> 'object' THEN false
        WHEN j = '{}'::jsonb THEN false
        WHEN (SELECT count(*) FROM jsonb_object_keys(j)) > 10 THEN false
        ELSE NOT EXISTS (
            SELECT 1 FROM jsonb_each(j) AS kv(k, v)
            WHERE NOT (
                (k IN ('f_name', 'l_name')
                    AND jsonb_typeof(v) = 'string'
                    AND (v #>> '{}') ~ '^[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\s\-]+$')
                OR
                (k = 'm_name'
                    AND (v = 'null'::jsonb
                         OR (jsonb_typeof(v) = 'string'
                             AND (v #>> '{}') ~ '^[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\s\-]+$')))
                OR
                (k = 'm_number'
                    AND (v = 'null'::jsonb
                         OR (jsonb_typeof(v) = 'string'
                             AND (v #>> '{}') ~ '^\+639\d{9}$')))
                OR
                (k = 'email'
                    AND jsonb_typeof(v) = 'string'
                    AND btrim(v #>> '{}') <> '')
                OR
                (k = 'rank'
                    AND jsonb_typeof(v) = 'string'
                    AND btrim(v #>> '{}') <> '')
                OR
                (k IN ('avatar_url', 'call_sign', 'unit')
                    AND (v = 'null'::jsonb
                         OR (jsonb_typeof(v) = 'string'
                             AND btrim(v #>> '{}') <> '')))
            )
        )
    END
$$;

CREATE TABLE IF NOT EXISTS responder_profile_change_request (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    responder_id UUID NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
    -- Captured at submission so a later transfer cannot re-route this request.
    command_center_id UUID NOT NULL REFERENCES command_center(id) ON DELETE RESTRICT,
    changes JSONB NOT NULL,
    reason TEXT,
    status profile_change_status NOT NULL DEFAULT 'pending',
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by_id UUID REFERENCES user_account(id) ON DELETE RESTRICT,
    reviewed_at TIMESTAMPTZ,
    reviewer_notes TEXT,

    CONSTRAINT chck_profile_change_shape CHECK (is_valid_profile_change(changes)),
    CONSTRAINT chck_profile_change_review_pair CHECK (
        (status IN ('pending', 'cancelled')
            AND reviewed_by_id IS NULL AND reviewed_at IS NULL)
        OR
        (status IN ('approved', 'rejected')
            AND reviewed_by_id IS NOT NULL AND reviewed_at IS NOT NULL)
    ),
    CONSTRAINT chck_profile_change_reviewer_not_self CHECK (
        reviewed_by_id IS NULL OR reviewed_by_id <> responder_id
    ),
    CONSTRAINT chck_profile_change_reject_reason CHECK (
        status <> 'rejected'
        OR (reviewer_notes IS NOT NULL AND btrim(reviewer_notes) <> '')
    ),
    CONSTRAINT chck_profile_change_reason_for_identity CHECK (
        NOT (changes ? 'f_name' OR changes ? 'l_name' OR changes ? 'm_name')
        OR (reason IS NOT NULL AND btrim(reason) <> '')
    )
);

CREATE UNIQUE INDEX uq_profile_change_pending_per_responder
    ON responder_profile_change_request(responder_id) WHERE status = 'pending';
CREATE INDEX idx_profile_change_cc_pending
    ON responder_profile_change_request(command_center_id) WHERE status = 'pending';
CREATE INDEX idx_profile_change_responder
    ON responder_profile_change_request(responder_id, submitted_at DESC);

-- BEFORE: cross-row and immutability rules that CHECK can't express.
CREATE OR REPLACE FUNCTION validate_profile_change_request()
RETURNS TRIGGER AS $$
DECLARE
    v_agency agency_type;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM user_account
            WHERE id = NEW.responder_id
              AND role = 'responder' AND account_status = 'active'
        ) THEN
            RAISE EXCEPTION 'responder % does not exist or is not an active responder', NEW.responder_id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM user_account
            WHERE id = NEW.responder_id
              AND command_center_id = NEW.command_center_id
        ) THEN
            RAISE EXCEPTION 'command_center_id does not match responder % current command center', NEW.responder_id
                USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.changes ? 'rank' THEN
            BEGIN
                PERFORM (NEW.changes->>'rank')::police_rank;
            EXCEPTION WHEN invalid_text_representation THEN
                RAISE EXCEPTION 'invalid rank: %', NEW.changes->>'rank'
                    USING ERRCODE = 'check_violation';
            END;
        END IF;

        IF NEW.changes ? 'call_sign' AND NEW.changes->>'call_sign' IS NULL THEN
            SELECT agency INTO v_agency FROM r_profile WHERE user_id = NEW.responder_id;
            IF v_agency IN ('police', 'mdrrmo') THEN
                RAISE EXCEPTION 'call_sign cannot be cleared for agency %', v_agency
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;

        RETURN NEW;
    END IF;

    -- UPDATE: terminal states are final; a re-do means cancel + resubmit.
    IF OLD.status <> 'pending' THEN
        RAISE EXCEPTION 'profile change request % is already %, cannot transition further', OLD.id, OLD.status
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.responder_id IS DISTINCT FROM OLD.responder_id
       OR NEW.command_center_id IS DISTINCT FROM OLD.command_center_id
       OR NEW.changes IS DISTINCT FROM OLD.changes THEN
        RAISE EXCEPTION 'responder_id, command_center_id and changes are immutable once submitted'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Reviewer must be an admin of the same CC (or super, for break-glass).
    IF NEW.status IN ('approved', 'rejected') THEN
        IF NOT EXISTS (
            SELECT 1 FROM user_account
            WHERE id = NEW.reviewed_by_id
              AND role IN ('admin', 'super')
              AND (role = 'super' OR command_center_id = NEW.command_center_id)
        ) THEN
            RAISE EXCEPTION 'reviewer must be an admin of command center %', NEW.command_center_id
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_validate_profile_change_request
BEFORE INSERT OR UPDATE ON responder_profile_change_request
FOR EACH ROW EXECUTE FUNCTION validate_profile_change_request();

-- AFTER: apply the approved change in the same transaction as status.
-- Clears *_verified_at when email/m_number actually change (002/004 discipline).
CREATE OR REPLACE FUNCTION apply_approved_profile_change()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status = 'approved' AND OLD.status = 'pending' THEN
        UPDATE user_account SET
            f_name = COALESCE(NEW.changes->>'f_name', f_name),
            l_name = COALESCE(NEW.changes->>'l_name', l_name),
            m_name = CASE WHEN NEW.changes ? 'm_name'
                          THEN NEW.changes->>'m_name' ELSE m_name END,
            email = COALESCE(NEW.changes->>'email', email),
            email_verified_at = CASE
                WHEN NEW.changes ? 'email'
                 AND NEW.changes->>'email' IS DISTINCT FROM email
                THEN NULL ELSE email_verified_at END,
            m_number = CASE WHEN NEW.changes ? 'm_number'
                            THEN NEW.changes->>'m_number' ELSE m_number END,
            phone_verified_at = CASE
                WHEN NEW.changes ? 'm_number'
                 AND NEW.changes->>'m_number' IS DISTINCT FROM m_number
                THEN NULL ELSE phone_verified_at END,
            avatar_url = CASE WHEN NEW.changes ? 'avatar_url'
                              THEN NEW.changes->>'avatar_url' ELSE avatar_url END
        WHERE id = NEW.responder_id;

        UPDATE r_profile SET
            call_sign = CASE WHEN NEW.changes ? 'call_sign'
                             THEN NEW.changes->>'call_sign' ELSE call_sign END,
            rank = COALESCE((NEW.changes->>'rank')::police_rank, rank),
            unit = CASE WHEN NEW.changes ? 'unit'
                        THEN NEW.changes->>'unit' ELSE unit END
        WHERE user_id = NEW.responder_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_apply_approved_profile_change
AFTER UPDATE OF status ON responder_profile_change_request
FOR EACH ROW
WHEN (NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved')
EXECUTE FUNCTION apply_approved_profile_change();

-- AFTER: audit (direct insert; audit_incident_event hard-codes 'incident').
CREATE OR REPLACE FUNCTION audit_profile_change_request()
RETURNS TRIGGER AS $$
DECLARE
    v_action audit_action;
    v_actor_id UUID;
    v_actor_name TEXT;
    v_old_payload JSONB;
    v_new_payload JSONB;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_action := 'SUBMIT_PROFILE_CHANGE_REQUEST';
        v_actor_id := COALESCE(current_app_user_id(), NEW.responder_id);
        v_new_payload := jsonb_build_object('status', NEW.status, 'changes', NEW.changes);
    ELSIF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
        v_old_payload := jsonb_build_object('status', OLD.status);
        IF NEW.status = 'approved' THEN
            v_action := 'APPROVE_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.reviewed_by_id);
            v_new_payload := jsonb_build_object('status', NEW.status, 'reviewer_notes', NEW.reviewer_notes);
        ELSIF NEW.status = 'rejected' THEN
            v_action := 'REJECT_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.reviewed_by_id);
            v_new_payload := jsonb_build_object('status', NEW.status, 'reviewer_notes', NEW.reviewer_notes);
        ELSIF NEW.status = 'cancelled' THEN
            v_action := 'CANCEL_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.responder_id);
            v_new_payload := jsonb_build_object('status', NEW.status);
        ELSE
            RETURN NEW;
        END IF;
    ELSE
        RETURN NEW;
    END IF;

    IF v_actor_id IS NOT NULL THEN
        SELECT f_name || ' ' || l_name INTO v_actor_name
        FROM user_account WHERE id = v_actor_id;
    END IF;

    INSERT INTO system_audit_log
        (actor_id, command_center_id, action, target_entity, target_id,
         old_payload, new_payload, actor_name)
    VALUES (
        v_actor_id, NEW.command_center_id, v_action,
        'profile_change_request', NEW.id,
        v_old_payload, v_new_payload, v_actor_name
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_profile_change_request
AFTER INSERT OR UPDATE ON responder_profile_change_request
FOR EACH ROW EXECUTE FUNCTION audit_profile_change_request();

-- AFTER: notify responder on review.
CREATE OR REPLACE FUNCTION notify_profile_change_result()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status IN ('approved', 'rejected') AND OLD.status IS DISTINCT FROM NEW.status THEN
        INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
        VALUES (
            NEW.responder_id,
            'profile_change_result',
            CASE WHEN NEW.status = 'approved'
                THEN 'success'::notification_tone_enum
                ELSE 'attention'::notification_tone_enum END,
            CASE WHEN NEW.status = 'approved'
                THEN 'Profile change approved'
                ELSE 'Profile change rejected' END,
            COALESCE(NEW.reviewer_notes,
                CASE WHEN NEW.status = 'approved'
                    THEN 'Your profile change request has been approved and applied.'
                    ELSE 'Your profile change request was rejected.' END),
            'profile_change_request',
            NEW.id
        );
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_notify_profile_change_result
AFTER UPDATE OF status ON responder_profile_change_request
FOR EACH ROW
WHEN (NEW.status IN ('approved', 'rejected') AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION notify_profile_change_result();

CREATE OR REPLACE VIEW command_center_profile_change_queue AS
SELECT
    r.id AS request_id,
    r.command_center_id,
    cc.name AS command_center_name,
    r.responder_id,
    u.f_name || ' ' || u.l_name AS responder_name,
    rp.agency,
    rp.call_sign AS current_call_sign,
    rp.rank AS current_rank,
    r.changes,
    r.reason,
    r.submitted_at,
    EXTRACT(EPOCH FROM (now() - r.submitted_at)) AS waiting_seconds
FROM responder_profile_change_request r
JOIN command_center cc ON cc.id = r.command_center_id
JOIN user_account u ON u.id = r.responder_id
LEFT JOIN r_profile rp ON rp.user_id = r.responder_id
WHERE r.status = 'pending';


-- Down Migration

DROP VIEW IF EXISTS command_center_profile_change_queue;

DROP TRIGGER IF EXISTS trg_notify_profile_change_result ON responder_profile_change_request;
DROP FUNCTION IF EXISTS notify_profile_change_result();

DROP TRIGGER IF EXISTS trg_audit_profile_change_request ON responder_profile_change_request;
DROP FUNCTION IF EXISTS audit_profile_change_request();

DROP TRIGGER IF EXISTS trg_apply_approved_profile_change ON responder_profile_change_request;
DROP FUNCTION IF EXISTS apply_approved_profile_change();

DROP TRIGGER IF EXISTS trg_validate_profile_change_request ON responder_profile_change_request;
DROP FUNCTION IF EXISTS validate_profile_change_request();

DROP TABLE IF EXISTS responder_profile_change_request CASCADE;
DROP FUNCTION IF EXISTS is_valid_profile_change(jsonb);
DROP TYPE IF EXISTS profile_change_status;
-- audit_action / notification_type_enum additions are left in place
-- (Postgres can't DROP VALUE in place; harmless if unused).