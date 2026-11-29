-- Up Migration
--
-- Audit-logs triggers for responder_profile_change_request.
-- DEPENDS ON: the migration that creates responder_profile_change_request
--             (022 in the original plan). Safe to re-apply if that migration
--             already created the same-named trigger.
--
-- DESIGN — the audit row is written by TRIGGER, not by the NestJS service.
-- (Consistent with audit_incident_event, audit_report_submission,
-- notify_and_audit_report_review; see 001 and 014.)
--
--   * ATOMICITY — the audit row commits or rolls back with the state change.
--     A service-side createAudit() call has a window where one commits and
--     the other fails, leaving either an unaudited approval or an audit row
--     for a request that's still pending.
--   * NO DRIFT — CC scope comes from NEW.command_center_id, which is
--     immutable after submission, so the audit row can never disagree with
--     the request row it describes.
--   * PROVABILITY — "every approval is audited" is a DB invariant, not a
--     promise every future NestJS code path will remember to honour.
--   * NO DOUBLE-AUDIT — the service MUST NOT also call AuditLogsService
--     .createAudit() for these actions. Doing so would write two rows per
--     event (trigger + service) and break any count/aggregate query.
--
-- PAYLOAD SHAPES:
--   submit  old=NULL  new={status, changes, before}
--   approve old={status:'pending'}  new={status, changes, reviewer_notes, after}
--   reject  old={status:'pending'}  new={status, changes, reviewer_notes}
--   cancel  old={status:'pending'}  new={status}
--
-- `before` (on submit) and `after` (on approve) are snapshots of the
-- responder's user_account + r_profile values for the fields named in
-- `changes`. Fields absent from the snapshot were not part of the request.
-- Explicit JSON nulls are preserved: `"unit": null` means the field was NULL
-- pre-change, not "wasn't part of this request".
--
-- TRIGGER ORDER — both this trigger and trg_apply_approved_profile_change
-- are AFTER UPDATE OF status. Postgres fires AFTER triggers in alphabetical
-- order by trigger name, so 'trg_apply_...' runs before 'trg_audit_...'.
-- The `after` snapshot depends on that ordering: it reads the just-applied
-- values. If you rename either trigger, preserve apply-first order.

-- ============================================================
-- 1. AUDIT ACTION ENUM VALUES
-- ============================================================
-- Safe if 022 already added them (IF NOT EXISTS).
--
-- Referencing a just-added enum value from a PL/pgSQL body does NOT trip
-- SQLSTATE 55P04 ("unsafe use of new value"). That error only fires when
-- the value is used in DML or a CHECK constraint in the SAME transaction.
-- Function bodies are stored as TEXT and compiled on first call, by which
-- time the ADD VALUE has committed. (Contrast with migrations 012/013,
-- where the CHECK-constraint usage forced a split.)
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'SUBMIT_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'APPROVE_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'REJECT_PROFILE_CHANGE_REQUEST';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'CANCEL_PROFILE_CHANGE_REQUEST';

-- ============================================================
-- 2. SNAPSHOT HELPER
-- ============================================================
-- Reads the responder's current user_account + r_profile values for exactly
-- the fields named in p_changes. Single scan of each table (via one join),
-- not one scan per field.
--
-- VOLATILE (the default): necessary so the `after` snapshot sees the values
-- written by trg_apply_approved_profile_change earlier in the same statement.
-- STABLE would see the statement-start snapshot and miss those writes.
CREATE OR REPLACE FUNCTION profile_snapshot_for_change(
    p_user_id UUID,
    p_changes JSONB
) RETURNS JSONB AS $$
    SELECT jsonb_object_agg(f.k, f.v)
    FROM (
        SELECT x.k, x.v
        FROM user_account u
        LEFT JOIN r_profile rp ON rp.user_id = u.id
        CROSS JOIN LATERAL (
            SELECT 'f_name'     AS k, to_jsonb(u.f_name)      AS v
            UNION ALL SELECT 'l_name',     to_jsonb(u.l_name)
            UNION ALL SELECT 'm_name',     to_jsonb(u.m_name)
            UNION ALL SELECT 'email',      to_jsonb(u.email)
            UNION ALL SELECT 'm_number',   to_jsonb(u.m_number)
            UNION ALL SELECT 'avatar_url', to_jsonb(u.avatar_url)
            UNION ALL SELECT 'call_sign',  to_jsonb(rp.call_sign)
            UNION ALL SELECT 'rank',       to_jsonb(rp.rank::text)
            UNION ALL SELECT 'unit',       to_jsonb(rp.unit)
        ) AS x
        WHERE u.id = p_user_id
    ) AS f
    WHERE p_changes ? f.k;
$$ LANGUAGE sql;

-- ============================================================
-- 3. AUDIT TRIGGER FUNCTION
-- ============================================================
CREATE OR REPLACE FUNCTION audit_profile_change_request()
RETURNS TRIGGER AS $$
DECLARE
    v_action      audit_action;
    v_actor_id    UUID;
    v_actor_name  TEXT;
    v_old_payload JSONB;
    v_new_payload JSONB;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_action   := 'SUBMIT_PROFILE_CHANGE_REQUEST';
        v_actor_id := COALESCE(current_app_user_id(), NEW.responder_id);

        v_new_payload := jsonb_build_object(
            'status',  NEW.status,
            'changes', NEW.changes,
            'before',  COALESCE(
                profile_snapshot_for_change(NEW.responder_id, NEW.changes),
                '{}'::jsonb
            )
        );

    ELSIF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
        v_old_payload := jsonb_build_object('status', OLD.status);

        IF NEW.status = 'approved' THEN
            v_action   := 'APPROVE_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.reviewed_by_id);

            -- trg_apply_approved_profile_change has already written the new
            -- values (alphabetical trigger order), so this read is post-apply.
            v_new_payload := jsonb_build_object(
                'status',         NEW.status,
                'changes',        NEW.changes,
                'reviewer_notes', NEW.reviewer_notes,
                'after',          COALESCE(
                    profile_snapshot_for_change(NEW.responder_id, NEW.changes),
                    '{}'::jsonb
                )
            );

        ELSIF NEW.status = 'rejected' THEN
            v_action   := 'REJECT_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.reviewed_by_id);
            v_new_payload := jsonb_build_object(
                'status',         NEW.status,
                'changes',        NEW.changes,
                'reviewer_notes', NEW.reviewer_notes
            );

        ELSIF NEW.status = 'cancelled' THEN
            v_action   := 'CANCEL_PROFILE_CHANGE_REQUEST';
            v_actor_id := COALESCE(current_app_user_id(), NEW.responder_id);
            v_new_payload := jsonb_build_object('status', NEW.status);

        ELSE
            RETURN NEW;
        END IF;

    ELSE
        -- UPDATE that isn't a status transition: nothing to audit.
        RETURN NEW;
    END IF;

    IF v_actor_id IS NOT NULL THEN
        SELECT f_name || ' ' || l_name
        INTO v_actor_name
        FROM user_account
        WHERE id = v_actor_id;
    END IF;

    INSERT INTO system_audit_log (
        actor_id, actor_name, command_center_id, action,
        target_entity, target_id, old_payload, new_payload
    ) VALUES (
        v_actor_id, v_actor_name, NEW.command_center_id, v_action,
        'profile_change_request', NEW.id, v_old_payload, v_new_payload
    );

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================
-- 4. TRIGGER
-- ============================================================
-- CREATE TRIGGER has no IF NOT EXISTS; drop-first makes this migration safe
-- to re-apply if 022 already created a same-named trigger.
DROP TRIGGER IF EXISTS trg_audit_profile_change_request
    ON responder_profile_change_request;

CREATE TRIGGER trg_audit_profile_change_request
AFTER INSERT OR UPDATE ON responder_profile_change_request
FOR EACH ROW
EXECUTE FUNCTION audit_profile_change_request();


-- Down Migration

DROP TRIGGER IF EXISTS trg_audit_profile_change_request
    ON responder_profile_change_request;
DROP FUNCTION IF EXISTS audit_profile_change_request();
DROP FUNCTION IF EXISTS profile_snapshot_for_change(UUID, JSONB);

-- Enum values deliberately retained: Postgres cannot DROP VALUE. Unused
-- labels are harmless. Removing them requires swapping the type, which
-- blocks until every row that already uses these actions is rewritten.