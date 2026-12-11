-- Up Migration

-- 1. First, update any existing invalid or dummy license numbers so the constraint can be applied.
-- (Modify this UPDATE based on what dummy data you currently have in your dev database).
UPDATE d_profile 
SET license_number = 'A-MT' 
WHERE license_number !~* '^(A|A1|B|B1|B2|C|D|BE|CE)[- ](AT|MT)$';

-- 2. Add the constraint. 
-- The ~* operator in Postgres means "case-insensitive regex match".
ALTER TABLE d_profile 
ADD CONSTRAINT chck_lto_license_format 
CHECK (license_number ~* '^(A|A1|B|B1|B2|C|D|BE|CE)[- ](AT|MT)$');


-- Down Migration

ALTER TABLE d_profile 
DROP CONSTRAINT IF EXISTS chck_lto_license_format;