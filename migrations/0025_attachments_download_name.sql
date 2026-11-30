-- 0025 — attachments: expand the download_name column
--
-- The column stays nullable while the previous instance still serves traffic: it inserts attachments
-- without this field, so the contract (NOT NULL and the generated-name index) lands in 0026.

ALTER TABLE attachments ADD COLUMN download_name text;

UPDATE attachments SET download_name = display_name WHERE download_name IS NULL;

UPDATE attachments SET display_name = 'generated-' || id::text
 WHERE origin = 'generated' AND display_name = 'generated-file';