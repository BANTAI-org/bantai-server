-- 023
-- Up Migration

-- Multi-claimant responders (cap 3), rich-data-sharing preference on drivers.
-- Peer-help eligibility gate is removed at the util/repo layer (no schema
-- change needed — `peerEligibleSql` becomes TRUE, which is a code change in
-- incidents.repository.ts). This migration covers the schema-level parts:
--
--   * drop the single-claim unique index
--   * allow EN_ROUTE -> CLAIMED in the transition graph
--   * rewrite sync_incident_from_assignment for multi-claim + lead rotation
--   * cap at 3 active claimants (trigger)
--   * verifier must not be an active claimant (trigger)
--   * report ownership transfer on claimant stand-down (trigger)
--   * ESCALATED notification fanout to all active claimants
--   * rich_data_audiences column on d_profile + enum
--
-- PRE-FLIGHT: run this first; should return zero rows.
--   SELECT incident_id, count(*) FROM incident_responder_assignment
--    WHERE status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
--    GROUP BY incident_id HAVING count(*) > 3;

-- ============================================================
-- 1. MULTI-CLAIMANT
-- ============================================================

DROP INDEX IF EXISTS uq_ira_one_active_claim;

CREATE OR REPLACE FUNCTION is_valid_incident_transition(
    p_from incident_status_enum,
    p_to incident_status_enum
) RETURNS BOOLEAN AS $$
    SELECT CASE p_from
        WHEN 'DETECTED' THEN
            p_to IN ('DISPATCHING', 'CLAIMED', 'ESCALATED', 'CANCELLED')
        WHEN 'DISPATCHING' THEN
            p_to IN ('CLAIMED', 'ESCALATED', 'CANCELLED')
        WHEN 'CLAIMED' THEN
            p_to IN ('EN_ROUTE', 'ON_SCENE', 'DISPATCHING', 'ESCALATED', 'CANCELLED')
        WHEN 'EN_ROUTE' THEN
            p_to IN ('CLAIMED', 'ON_SCENE', 'DISPATCHING', 'ESCALATED', 'CANCELLED')
        WHEN 'ON_SCENE' THEN
            p_to IN ('AWAITING_VERIFICATION', 'RESOLVED', 'ESCALATED', 'CANCELLED')
        WHEN 'AWAITING_VERIFICATION' THEN
            p_to IN ('ON_SCENE', 'RESOLVED', 'ESCALATED', 'CANCELLED')
        WHEN 'ESCALATED' THEN
            p_to IN ('DISPATCHING', 'CLAIMED', 'EN_ROUTE', 'ON_SCENE',
                     'AWAITING_VERIFICATION', 'RESOLVED', 'CANCELLED')
        ELSE FALSE
    END
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION sync_incident_from_assignment()
RETURNS TRIGGER AS $$
DECLARE
    v_incident incident%ROWTYPE;
    v_active_count int;
    v_has_arrived boolean;
    v_has_enroute boolean;
    v_has_claimed boolean;
    v_lead uuid;
    v_desired incident_status_enum;
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN
        RETURN NEW;
    END IF;

    SELECT * INTO v_incident FROM incident WHERE id = NEW.incident_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NEW; END IF;

    IF v_incident.status IN ('RESOLVED', 'CANCELLED') THEN
        RETURN NEW;
    END IF;

    SELECT count(*)::int,
           COALESCE(bool_or(status = 'ARRIVED'), false),
           COALESCE(bool_or(status = 'EN_ROUTE'), false),
           COALESCE(bool_or(status = 'CLAIMED'), false)
      INTO v_active_count, v_has_arrived, v_has_enroute, v_has_claimed
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

    SELECT responder_id INTO v_lead
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
     ORDER BY responded_at ASC NULLS LAST, offered_at ASC
     LIMIT 1;

    IF v_incident.status = 'ESCALATED' THEN
        IF NEW.status = 'CLAIMED' AND OLD.status = 'OFFERED' THEN
            UPDATE incident
               SET status = 'CLAIMED',
                   claimed_by_id = COALESCE(v_lead, NEW.responder_id)
             WHERE id = NEW.incident_id;
        ELSIF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
            UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    IF v_incident.status = 'AWAITING_VERIFICATION' THEN
        IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
            UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    IF v_active_count = 0 THEN
        IF v_incident.status IN ('CLAIMED', 'EN_ROUTE') THEN
            UPDATE incident SET status = 'DISPATCHING' WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    IF v_has_arrived THEN v_desired := 'ON_SCENE';
    ELSIF v_has_enroute THEN v_desired := 'EN_ROUTE';
    ELSIF v_has_claimed THEN v_desired := 'CLAIMED';
    ELSE v_desired := NULL;
    END IF;

    IF v_desired IS NOT NULL AND v_desired <> v_incident.status THEN
        IF is_valid_incident_transition(v_incident.status, v_desired) THEN
            UPDATE incident
               SET status = v_desired,
                   claimed_by_id = COALESCE(v_lead, claimed_by_id)
             WHERE id = NEW.incident_id;
        ELSE
            IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
                UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
            END IF;
        END IF;
    ELSE
        IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
            UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_active_claimant_cap()
RETURNS TRIGGER AS $$
DECLARE
    v_count int;
BEGIN
    IF NEW.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED') THEN
        SELECT count(*)::int INTO v_count
          FROM incident_responder_assignment
         WHERE incident_id = NEW.incident_id
           AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
           AND id <> NEW.id;
        IF v_count >= 3 THEN
            RAISE EXCEPTION 'incident % already has 3 active claimants', NEW.incident_id
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_active_claimant_cap ON incident_responder_assignment;
CREATE TRIGGER trg_enforce_active_claimant_cap
BEFORE INSERT OR UPDATE OF status ON incident_responder_assignment
FOR EACH ROW
EXECUTE FUNCTION enforce_active_claimant_cap();

CREATE OR REPLACE FUNCTION enforce_verifier_not_active_claimant()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.verified_by_id IS NOT NULL AND NEW.verified_at IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM incident_responder_assignment a
             WHERE a.incident_id = NEW.id
               AND a.responder_id = NEW.verified_by_id
               AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
        ) THEN
            RAISE EXCEPTION 'verifier % is an active claimant on incident %', NEW.verified_by_id, NEW.id
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_verifier_not_active_claimant ON incident;
CREATE TRIGGER trg_enforce_verifier_not_active_claimant
BEFORE UPDATE OF verified_by_id, verified_at ON incident
FOR EACH ROW
EXECUTE FUNCTION enforce_verifier_not_active_claimant();

CREATE OR REPLACE FUNCTION reassign_report_owner_on_stand_down()
RETURNS TRIGGER AS $$
DECLARE
    v_cc uuid;
    v_new_reporter uuid;
BEGIN
    IF NEW.status = 'STOOD_DOWN' AND OLD.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED') THEN
        SELECT command_center_id INTO v_cc FROM user_account WHERE id = OLD.responder_id;
        IF v_cc IS NOT NULL THEN
            SELECT a.responder_id INTO v_new_reporter
              FROM incident_responder_assignment a
              JOIN user_account u ON u.id = a.responder_id
             WHERE a.incident_id = NEW.incident_id
               AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
               AND u.command_center_id = v_cc
               AND a.responder_id <> OLD.responder_id
             ORDER BY a.responded_at ASC NULLS LAST, a.offered_at ASC
             LIMIT 1;

            IF v_new_reporter IS NOT NULL THEN
                UPDATE incident_report r
                   SET assigned_reporter_id = v_new_reporter
                 WHERE r.incident_id = NEW.incident_id
                   AND r.command_center_id = v_cc
                   AND r.assigned_reporter_id = OLD.responder_id
                   AND r.status IN ('draft', 'needs_revision');
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reassign_report_owner_on_stand_down ON incident_responder_assignment;
CREATE TRIGGER trg_reassign_report_owner_on_stand_down
AFTER UPDATE OF status ON incident_responder_assignment
FOR EACH ROW
EXECUTE FUNCTION reassign_report_owner_on_stand_down();

CREATE OR REPLACE FUNCTION incident_after_change()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status THEN

        IF NEW.status = 'CLAIMED' THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), NEW.claimed_by_id), NULL,
                'CLAIM_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object('status', NEW.status, 'claimed_by_id', NEW.claimed_by_id)
            );

        ELSIF NEW.status = 'DISPATCHING' AND OLD.claimed_by_id IS NOT NULL THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), OLD.claimed_by_id), NULL,
                'RELEASE_INCIDENT_CLAIM', NEW.id,
                jsonb_build_object('status', OLD.status, 'claimed_by_id', OLD.claimed_by_id),
                jsonb_build_object('status', NEW.status)
            );
            UPDATE incident_responder_assignment
               SET status = 'STOOD_DOWN'
             WHERE incident_id = NEW.id
               AND responder_id = OLD.claimed_by_id
               AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

        ELSIF NEW.status = 'ESCALATED' THEN
            INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
            SELECT a.responder_id,
                   'incident_escalated',
                   'attention',
                   'Incident escalated',
                   'The incident you are handling has been escalated to a command center.',
                   'incident',
                   NEW.id
              FROM incident_responder_assignment a
             WHERE a.incident_id = NEW.id
               AND a.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');
            IF NOT FOUND AND NEW.claimed_by_id IS NOT NULL THEN
                INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
                VALUES (NEW.claimed_by_id, 'incident_escalated', 'attention',
                        'Incident escalated',
                        'The incident you are handling has been escalated to a command center.',
                        'incident', NEW.id);
            END IF;

        ELSIF NEW.status = 'RESOLVED' THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), NEW.resolved_by_id, NEW.verified_by_id, NEW.claimed_by_id),
                NULL, 'RESOLVE_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object(
                    'status', NEW.status,
                    'outcome', NEW.outcome,
                    'threat_category', NEW.threat_category,
                    'threat_level', NEW.threat_level,
                    'verified', NEW.verified_at IS NOT NULL
                )
            );
            INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
            SELECT ara.responder_id, 'incident_resolved', 'success',
                   'Incident resolved',
                   'The incident you were dispatched to has been resolved.',
                   'incident', NEW.id
              FROM incident_responder_assignment ara
             WHERE ara.incident_id = NEW.id
               AND ara.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

        ELSIF NEW.status = 'CANCELLED' THEN
            PERFORM audit_incident_event(
                current_app_user_id(), NULL, 'CANCEL_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object('status', NEW.status)
            );
        END IF;

        IF NEW.status IN ('RESOLVED', 'CANCELLED') THEN
            UPDATE incident_responder_assignment
               SET status = 'EXPIRED'
             WHERE incident_id = NEW.id AND status = 'OFFERED';
        END IF;

        IF OLD.status = 'ESCALATED' THEN
            UPDATE incident_escalation
               SET closed_at = now()
             WHERE incident_id = NEW.id AND closed_at IS NULL;
        END IF;
    END IF;

    IF NEW.verified_at IS NOT NULL AND OLD.verified_at IS NULL THEN
        PERFORM audit_incident_event(
            COALESCE(current_app_user_id(), NEW.verified_by_id), NULL,
            'VERIFY_INCIDENT', NEW.id, NULL,
            jsonb_build_object('verified_by_id', NEW.verified_by_id, 'notes', NEW.verification_notes)
        );
    END IF;

    IF NEW.threat_level IS DISTINCT FROM OLD.threat_level
       OR NEW.threat_category IS DISTINCT FROM OLD.threat_category THEN
        PERFORM audit_incident_event(
            COALESCE(current_app_user_id(), NEW.claimed_by_id), NULL,
            'CHANGE_THREAT_LEVEL', NEW.id,
            jsonb_build_object('threat_category', OLD.threat_category, 'threat_level', OLD.threat_level),
            jsonb_build_object('threat_category', NEW.threat_category, 'threat_level', NEW.threat_level)
        );
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================
-- 2. RICH DATA SHARING
-- ============================================================

CREATE TYPE rich_data_audience AS ENUM ('all', 'admin', 'responder', 'peer');

ALTER TABLE d_profile
  ADD COLUMN rich_data_audiences rich_data_audience[] NOT NULL DEFAULT ARRAY['responder']::rich_data_audience[];

COMMENT ON COLUMN d_profile.rich_data_audiences IS
  'Audience(s) allowed to see the driver''s rich data fields (emergency_contacts, date_of_birth, plate_number, license_number, vehicle_model, vehicle_color, medical_conditions). Empty array = nobody but the driver sees them. "all" overrides the others. Applied in IncidentRepository.findDriverBriefs on the full-visibility path.';

-- ============================================================
-- Down Migration
-- ============================================================
-- Reverses every change in 023, in dependency order.
--
-- CAVEAT (step 6): recreating uq_ira_one_active_claim fails if any incident
-- still has >1 active claimant (CLAIMED/EN_ROUTE/ARRIVED). That is intentional
-- — you cannot safely downgrade to single-claim while live multi-claim data
-- exists. Resolve those incidents first (STOOD_DOWN the non-lead) before
-- running this against real data. CI/dev (empty tables) is unaffected.
--
-- BEFORE THIS FIX: this section was commented out. `down 999` left
-- `rich_data_audience` behind, `up` re-apply at 023 raised 42710
-- "type already exists". Fix: drop the column, then the type.

-- 1. Drop 023's added triggers (they reference the functions below).
DROP TRIGGER IF EXISTS trg_reassign_report_owner_on_stand_down ON incident_responder_assignment;
DROP TRIGGER IF EXISTS trg_enforce_verifier_not_active_claimant ON incident;
DROP TRIGGER IF EXISTS trg_enforce_active_claimant_cap ON incident_responder_assignment;

-- 2. Drop 023's added functions.
DROP FUNCTION IF EXISTS reassign_report_owner_on_stand_down();
DROP FUNCTION IF EXISTS enforce_verifier_not_active_claimant();
DROP FUNCTION IF EXISTS enforce_active_claimant_cap();

-- 3. Drop the column FIRST (it depends on the type).
ALTER TABLE d_profile DROP COLUMN IF EXISTS rich_data_audiences;

-- 4. Now the type can go.
DROP TYPE IF EXISTS rich_data_audience;

-- 5. Restore 001's versions of the modified functions.
-- (CREATE OR REPLACE is safe: the existing triggers keep referencing the
-- same function name, they just get the 001 body back.)

-- 5a. is_valid_incident_transition — remove the EN_ROUTE -> CLAIMED edge.
CREATE OR REPLACE FUNCTION is_valid_incident_transition(
    p_from incident_status_enum,
    p_to incident_status_enum
) RETURNS BOOLEAN AS $$
    SELECT CASE p_from
        WHEN 'DETECTED' THEN
            p_to IN ('DISPATCHING', 'CLAIMED', 'ESCALATED', 'CANCELLED')
        WHEN 'DISPATCHING' THEN
            p_to IN ('CLAIMED', 'ESCALATED', 'CANCELLED')
        WHEN 'CLAIMED' THEN
            p_to IN ('EN_ROUTE', 'ON_SCENE', 'DISPATCHING', 'ESCALATED', 'CANCELLED')
        WHEN 'EN_ROUTE' THEN
            p_to IN ('ON_SCENE', 'DISPATCHING', 'ESCALATED', 'CANCELLED')
        WHEN 'ON_SCENE' THEN
            p_to IN ('AWAITING_VERIFICATION', 'RESOLVED', 'ESCALATED', 'CANCELLED')
        WHEN 'AWAITING_VERIFICATION' THEN
            p_to IN ('ON_SCENE', 'RESOLVED', 'ESCALATED', 'CANCELLED')
        WHEN 'ESCALATED' THEN
            p_to IN ('DISPATCHING', 'CLAIMED', 'EN_ROUTE', 'ON_SCENE',
                     'AWAITING_VERIFICATION', 'RESOLVED', 'CANCELLED')
        ELSE FALSE
    END
$$ LANGUAGE sql IMMUTABLE;

-- 5b. sync_incident_from_assignment — restore single-claim model
-- (LOST_RACE void, RAISE on impossible claim, per-assignment transitions).
CREATE OR REPLACE FUNCTION sync_incident_from_assignment()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN
        RETURN NEW;
    END IF;

    IF NEW.status = 'CLAIMED' THEN
        UPDATE incident
        SET status = 'CLAIMED', claimed_by_id = NEW.responder_id
        WHERE id = NEW.incident_id
          AND status IN ('DETECTED', 'DISPATCHING', 'ESCALATED');
        IF NOT FOUND THEN
            RAISE EXCEPTION 'incident % cannot be claimed in its current state', NEW.incident_id
                USING ERRCODE = 'check_violation';
        END IF;

        UPDATE incident_responder_assignment
        SET status = 'LOST_RACE'
        WHERE incident_id = NEW.incident_id
          AND id <> NEW.id
          AND status = 'OFFERED';

    ELSIF NEW.status = 'EN_ROUTE' THEN
        UPDATE incident
        SET status = 'EN_ROUTE'
        WHERE id = NEW.incident_id
          AND status = 'CLAIMED'
          AND claimed_by_id = NEW.responder_id;

    ELSIF NEW.status = 'ARRIVED' THEN
        UPDATE incident
        SET status = 'ON_SCENE'
        WHERE id = NEW.incident_id
          AND status IN ('CLAIMED', 'EN_ROUTE')
          AND claimed_by_id = NEW.responder_id;

    ELSIF NEW.status = 'STOOD_DOWN' AND TG_OP = 'UPDATE'
          AND OLD.status IN ('CLAIMED', 'EN_ROUTE') THEN
        UPDATE incident
        SET status = 'DISPATCHING'
        WHERE id = NEW.incident_id
          AND status IN ('CLAIMED', 'EN_ROUTE')
          AND claimed_by_id = NEW.responder_id;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 5c. incident_after_change — restore lead-only ESCALATED notification
-- (was: fanout to every active claimant).
CREATE OR REPLACE FUNCTION incident_after_change()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status THEN

        IF NEW.status = 'CLAIMED' THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), NEW.claimed_by_id), NULL,
                'CLAIM_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object('status', NEW.status, 'claimed_by_id', NEW.claimed_by_id)
            );

        ELSIF NEW.status = 'DISPATCHING' AND OLD.claimed_by_id IS NOT NULL THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), OLD.claimed_by_id), NULL,
                'RELEASE_INCIDENT_CLAIM', NEW.id,
                jsonb_build_object('status', OLD.status, 'claimed_by_id', OLD.claimed_by_id),
                jsonb_build_object('status', NEW.status)
            );
            UPDATE incident_responder_assignment
               SET status = 'STOOD_DOWN'
             WHERE incident_id = NEW.id
               AND responder_id = OLD.claimed_by_id
               AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

        ELSIF NEW.status = 'ESCALATED' THEN
            IF NEW.claimed_by_id IS NOT NULL THEN
                INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
                VALUES (
                    NEW.claimed_by_id,
                    'incident_escalated',
                    'attention',
                    'Incident escalated',
                    'The incident you are handling has been escalated to a command center.',
                    'incident',
                    NEW.id
                );
            END IF;

        ELSIF NEW.status = 'RESOLVED' THEN
            PERFORM audit_incident_event(
                COALESCE(current_app_user_id(), NEW.resolved_by_id, NEW.verified_by_id, NEW.claimed_by_id),
                NULL, 'RESOLVE_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object(
                    'status', NEW.status,
                    'outcome', NEW.outcome,
                    'threat_category', NEW.threat_category,
                    'threat_level', NEW.threat_level,
                    'verified', NEW.verified_at IS NOT NULL
                )
            );
            INSERT INTO notification (user_id, type, tone, title, body, related_entity, related_entity_id)
            SELECT ara.responder_id, 'incident_resolved', 'success',
                   'Incident resolved',
                   'The incident you were dispatched to has been resolved.',
                   'incident', NEW.id
              FROM incident_responder_assignment ara
             WHERE ara.incident_id = NEW.id
               AND ara.status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

        ELSIF NEW.status = 'CANCELLED' THEN
            PERFORM audit_incident_event(
                current_app_user_id(), NULL, 'CANCEL_INCIDENT', NEW.id,
                jsonb_build_object('status', OLD.status),
                jsonb_build_object('status', NEW.status)
            );
        END IF;

        IF NEW.status IN ('RESOLVED', 'CANCELLED') THEN
            UPDATE incident_responder_assignment
               SET status = 'EXPIRED'
             WHERE incident_id = NEW.id AND status = 'OFFERED';
        END IF;

        IF OLD.status = 'ESCALATED' THEN
            UPDATE incident_escalation
               SET closed_at = now()
             WHERE incident_id = NEW.id AND closed_at IS NULL;
        END IF;
    END IF;

    IF NEW.verified_at IS NOT NULL AND OLD.verified_at IS NULL THEN
        PERFORM audit_incident_event(
            COALESCE(current_app_user_id(), NEW.verified_by_id), NULL,
            'VERIFY_INCIDENT', NEW.id, NULL,
            jsonb_build_object('verified_by_id', NEW.verified_by_id, 'notes', NEW.verification_notes)
        );
    END IF;

    IF NEW.threat_level IS DISTINCT FROM OLD.threat_level
       OR NEW.threat_category IS DISTINCT FROM OLD.threat_category THEN
        PERFORM audit_incident_event(
            COALESCE(current_app_user_id(), NEW.claimed_by_id), NULL,
            'CHANGE_THREAT_LEVEL', NEW.id,
            jsonb_build_object('threat_category', OLD.threat_category, 'threat_level', OLD.threat_level),
            jsonb_build_object('threat_category', NEW.threat_category, 'threat_level', NEW.threat_level)
        );
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 6. Recreate 001's single-claim unique index.
-- FAILS if any incident still has >1 active claimant — intentional,
-- see the CAVEAT at the top of this DOWN section.
CREATE UNIQUE INDEX uq_ira_one_active_claim
    ON incident_responder_assignment(incident_id)
    WHERE status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');