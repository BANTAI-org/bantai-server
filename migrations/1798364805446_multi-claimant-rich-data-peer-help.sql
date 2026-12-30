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

-- The partial unique index enforced exactly one active claimant per incident.
-- Dropped in favour of the cap trigger (<= 3) below.
DROP INDEX IF EXISTS uq_ira_one_active_claim;

-- Widen the transition graph: EN_ROUTE -> CLAIMED is needed when the last
-- en-route claimant stands down and only CLAIMED claimants remain.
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

-- Rewritten for multi-claim.
--   * No RAISE on re-claim (previous "exactly one" behaviour).
--   * No auto-void of remaining OFFERED rows — offers stay open so a slot
--     can be refilled after a stand-down without a re-wave.
--   * `claimed_by_id` = earliest active claimant by responded_at.
--   * Incident status is the AGGREGATE of active assignment statuses.
--   * ESCALATED and AWAITING_VERIFICATION are sticky — only a new claim
--     (OFFERED -> CLAIMED) leaves ESCALATED; neither regresses on stand-down.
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

    -- Serialise the aggregate write per incident.
    SELECT * INTO v_incident FROM incident WHERE id = NEW.incident_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NEW; END IF;

    -- Terminal: nothing to do (resolve/cancel paths update assignments
    -- themselves in the same transaction; the incident's own status is
    -- already terminal, so we bail out here).
    IF v_incident.status IN ('RESOLVED', 'CANCELLED') THEN
        RETURN NEW;
    END IF;

    -- Aggregate the current active set.
    SELECT count(*)::int,
           COALESCE(bool_or(status = 'ARRIVED'), false),
           COALESCE(bool_or(status = 'EN_ROUTE'), false),
           COALESCE(bool_or(status = 'CLAIMED'), false)
      INTO v_active_count, v_has_arrived, v_has_enroute, v_has_claimed
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

    -- Lead = earliest active claimant.
    SELECT responder_id INTO v_lead
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
     ORDER BY responded_at ASC NULLS LAST, offered_at ASC
     LIMIT 1;

    -- ESCALATED stickiness: only a NEW claim (OFFERED -> CLAIMED) leaves it.
    -- Anything else rotates the lead but keeps the incident ESCALATED.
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

    -- AWAITING_VERIFICATION stickiness: only rotate the lead.
    IF v_incident.status = 'AWAITING_VERIFICATION' THEN
        IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
            UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    -- Zero active claimants: back to the pool, but only from CLAIMED / EN_ROUTE.
    -- (ON_SCENE cannot reach zero — an ARRIVED assignment cannot stand down.
    --  If a resolve/cancel happened, we already returned above.)
    IF v_active_count = 0 THEN
        IF v_incident.status IN ('CLAIMED', 'EN_ROUTE') THEN
            UPDATE incident SET status = 'DISPATCHING' WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    -- Desired aggregate status from active set.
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
            -- Defensive: shouldn't happen with the current transition graph
            -- (the only new edge we needed was EN_ROUTE -> CLAIMED).
            IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
                UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
            END IF;
        END IF;
    ELSE
        -- Status unchanged — still rotate lead if it drifted.
        IF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
            UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- Trigger trg_sync_incident_from_assignment already exists (001); replacing
-- the function body is enough.

-- Cap: at most 3 active claimants per incident. The primary enforcement is
-- the advisory-locked claim transaction in IncidentRepository.claimIncident
-- (returns 'cap_reached' -> service 409). This trigger is the DB backstop
-- for raw SQL / concurrent-inserter races.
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

-- Verifier must not be an active claimant. The existing
-- chck_incident_verifier_not_claimant only compares against claimed_by_id
-- (the lead) — that's insufficient under multi-claim: a non-lead active
-- claimant could verify their own incident. A CHECK cannot reach another
-- table, so this lives in a BEFORE trigger. Former claimants (STOOD_DOWN /
-- LOST_RACE / etc.) may still verify — only ACTIVE claimants are barred.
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

-- Report ownership transfer on stand-down.
--
-- When the reporter stands down while their report is still editable
-- (draft / needs_revision), ownership transfers to the next-earliest active
-- claimant of the same command center. Reports already submitted or under
-- review keep their reporter (submitted_by_id is immutable once set; the
-- reporter field is not touched).
--
-- EDGE CASE (documented, not auto-handled): if the standing-down reporter
-- was the ONLY active claimant of their command center on this incident,
-- no eligible successor exists. The report stays in 'draft' /
-- 'needs_revision' with assigned_reporter_id pointing at a stood-down
-- responder. A command center admin must reassign or discard it manually.
-- The UI should surface those — see §Flag below.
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

-- Escalation notifications fan out to every active claimant (previously
-- only the lead — the single-row VALUES insert). This is the full
-- incident_after_change function with only the ESCALATED branch changed.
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
            -- The old claimant must stop counting as active so a new
            -- winner can claim without hitting the cap.
            UPDATE incident_responder_assignment
               SET status = 'STOOD_DOWN'
             WHERE incident_id = NEW.id
               AND responder_id = OLD.claimed_by_id
               AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');

        ELSIF NEW.status = 'ESCALATED' THEN
            -- Fan out to every active claimant (was: lead only).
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
            -- Defensive fallback if somehow no active assignments exist
            -- (shouldn't happen — ESCALATED requires a prior claim path).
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

        -- Nothing left to accept once the incident is over.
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
-- Multi-select audience: how the driver wants their rich data broadcast
-- on incident payloads. Empty array = off (only the driver themselves
-- sees their own data). Default: ['responder'] — matches the product
-- recommendation to share with barangay_tanod / police / mdrrmo.
--
-- Enum values:
--   all        every viewer (admins, responders, peers)
--   admin      command-center admins
--   responder  responders (police, barangay_tanod, mdrrmo)
--   peer       peer responding-drivers (en_route / on_scene)
CREATE TYPE rich_data_audience AS ENUM ('all', 'admin', 'responder', 'peer');

ALTER TABLE d_profile
  ADD COLUMN rich_data_audiences rich_data_audience[] NOT NULL DEFAULT ARRAY['responder']::rich_data_audience[];

COMMENT ON COLUMN d_profile.rich_data_audiences IS
  'Audience(s) allowed to see the driver''s rich data fields (emergency_contacts, date_of_birth, plate_number, license_number, vehicle_model, vehicle_color, medical_conditions). Empty array = nobody but the driver sees them. "all" overrides the others. Applied in IncidentRepository.findDriverBriefs on the full-visibility path.';

-- ============================================================
-- DOWN MIGRATION
-- ============================================================
-- Reverse order. NOTE: restoring uq_ira_one_active_claim fails if any
-- incident currently has >1 active claimant — resolve those first (either
-- pick the earliest and STOOD_DOWN the rest, or run the rework migrations
-- in a test DB only).
--
-- DROP TRIGGER IF EXISTS trg_enforce_active_claimant_cap ON incident_responder_assignment;
-- DROP FUNCTION IF EXISTS enforce_active_claimant_cap();
--
-- DROP TRIGGER IF EXISTS trg_enforce_verifier_not_active_claimant ON incident;
-- DROP FUNCTION IF EXISTS enforce_verifier_not_active_claimant();
--
-- DROP TRIGGER IF EXISTS trg_reassign_report_owner_on_stand_down ON incident_responder_assignment;
-- DROP FUNCTION IF EXISTS reassign_report_owner_on_stand_down();
--
-- CREATE OR REPLACE FUNCTION incident_after_change() ... (restore 001 body)
-- CREATE OR REPLACE FUNCTION sync_incident_from_assignment() ... (restore 001 body)
-- CREATE OR REPLACE FUNCTION is_valid_incident_transition(...) ... (restore 001 body, no EN_ROUTE -> CLAIMED edge)
--
-- ALTER TABLE d_profile DROP COLUMN IF EXISTS rich_data_audiences;
-- DROP TYPE IF EXISTS rich_data_audience;
--
-- CREATE UNIQUE INDEX uq_ira_one_active_claim
--     ON incident_responder_assignment(incident_id)
--     WHERE status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED');