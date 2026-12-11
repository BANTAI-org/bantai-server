-- 017
-- Up Migration
--
-- Enforce a legal minimum age of 18 for all drivers.
--
-- Why a trigger and not a CHECK constraint?
-- A `CHECK` constraint requires IMMUTABLE functions. `CURRENT_DATE` is STABLE
-- (it changes every day), so Postgres will reject any CHECK constraint that tries
-- to use it. A BEFORE INSERT OR UPDATE trigger achieves the exact same guard
-- and evaluates the age only when a driver's profile is actually created or modified.

CREATE OR REPLACE FUNCTION enforce_driver_legal_age()
RETURNS TRIGGER AS $$
BEGIN
    -- If date_of_birth is being set, ensure the driver is at least 18 years old.
    IF NEW.date_of_birth IS NOT NULL AND NEW.date_of_birth > CURRENT_DATE - INTERVAL '18 years' THEN
        RAISE EXCEPTION 'Driver must be at least 18 years old to register.'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_enforce_driver_legal_age
BEFORE INSERT OR UPDATE OF date_of_birth ON d_profile
FOR EACH ROW
EXECUTE FUNCTION enforce_driver_legal_age();


-- Down Migration

DROP TRIGGER IF EXISTS trg_enforce_driver_legal_age ON d_profile;
DROP FUNCTION IF EXISTS enforce_driver_legal_age();