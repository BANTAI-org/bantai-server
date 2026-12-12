-- Up Migration
-- Expand the allowed radius for dispatch waves from 3km to 10km.
ALTER TABLE incident_dispatch_wave 
DROP CONSTRAINT IF EXISTS chck_wave_radius_range;

ALTER TABLE incident_dispatch_wave 
ADD CONSTRAINT chck_wave_radius_range CHECK (radius_meters BETWEEN 1000 AND 10000);

-- Down Migration
ALTER TABLE incident_dispatch_wave 
DROP CONSTRAINT IF EXISTS chck_wave_radius_range;

ALTER TABLE incident_dispatch_wave 
ADD CONSTRAINT chck_wave_radius_range CHECK (radius_meters BETWEEN 1000 AND 3000);