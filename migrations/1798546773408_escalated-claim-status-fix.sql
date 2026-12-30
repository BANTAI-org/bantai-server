-- 024
-- Up Migration
-- A new claim on an ESCALATED incident takes its status from ALL active
-- assignments (ON_SCENE > EN_ROUTE > CLAIMED) instead of always CLAIMED.
-- Only the ESCALATED branch differs from 023.
-- The rollback section restores the 023 function.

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

    -- Lead = earliest active claimant.
    SELECT responder_id INTO v_lead
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
     ORDER BY responded_at ASC NULLS LAST, offered_at ASC
     LIMIT 1;

    IF v_has_arrived THEN v_desired := 'ON_SCENE';
    ELSIF v_has_enroute THEN v_desired := 'EN_ROUTE';
    ELSIF v_has_claimed THEN v_desired := 'CLAIMED';
    ELSE v_desired := NULL;
    END IF;

    -- ESCALATED stickiness: only a NEW claim (OFFERED -> CLAIMED) leaves it.
    IF v_incident.status = 'ESCALATED' THEN
        IF NEW.status = 'CLAIMED' AND OLD.status = 'OFFERED' THEN
            UPDATE incident
               SET status = COALESCE(v_desired, 'CLAIMED'::incident_status_enum),
                   claimed_by_id = COALESCE(v_lead, NEW.responder_id)
             WHERE id = NEW.incident_id;
        ELSIF v_lead IS NOT NULL AND v_lead IS DISTINCT FROM v_incident.claimed_by_id THEN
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
    IF v_active_count = 0 THEN
        IF v_incident.status IN ('CLAIMED', 'EN_ROUTE') THEN
            UPDATE incident SET status = 'DISPATCHING' WHERE id = NEW.incident_id;
        END IF;
        RETURN NEW;
    END IF;

    IF v_desired IS NOT NULL AND v_desired <> v_incident.status
       AND is_valid_incident_transition(v_incident.status, v_desired) THEN
        UPDATE incident
           SET status = v_desired,
               claimed_by_id = COALESCE(v_lead, claimed_by_id)
         WHERE id = NEW.incident_id;
    ELSIF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
        UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Repair incidents already left behind an arrived responder.
UPDATE incident i
   SET status = 'ON_SCENE'
 WHERE i.status IN ('CLAIMED', 'EN_ROUTE')
   AND EXISTS (SELECT 1 FROM incident_responder_assignment a
                WHERE a.incident_id = i.id AND a.status = 'ARRIVED');

-- Down Migration
-- Restores the 023 function. The ON_SCENE repair above is NOT reverted:
-- the previous status of those incidents is not recorded here.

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

    -- Lead = earliest active claimant.
    SELECT responder_id INTO v_lead
      FROM incident_responder_assignment
     WHERE incident_id = NEW.incident_id
       AND status IN ('CLAIMED', 'EN_ROUTE', 'ARRIVED')
     ORDER BY responded_at ASC NULLS LAST, offered_at ASC
     LIMIT 1;

    -- ESCALATED stickiness: only a NEW claim (OFFERED -> CLAIMED) leaves it.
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

    IF v_desired IS NOT NULL AND v_desired <> v_incident.status
       AND is_valid_incident_transition(v_incident.status, v_desired) THEN
        UPDATE incident
           SET status = v_desired,
               claimed_by_id = COALESCE(v_lead, claimed_by_id)
         WHERE id = NEW.incident_id;
    ELSIF v_lead IS NOT NULL AND v_lead <> v_incident.claimed_by_id THEN
        UPDATE incident SET claimed_by_id = v_lead WHERE id = NEW.incident_id;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;