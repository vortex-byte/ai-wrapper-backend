-- 0026 — attachments: contract the download_name column after the green deploy
--
-- Runs only once the previous instance no longer writes attachments. Backfills the rows it created
-- with a NULL or blank name, renames any leftover generated placeholders, then enforces the invariants.

UPDATE attachments SET download_name = display_name
 WHERE download_name IS NULL OR btrim(download_name) = '';

UPDATE attachments SET display_name = 'generated-' || id::text
 WHERE origin = 'generated' AND display_name = 'generated-file';

UPDATE attachments
   SET download_name = download_name || CASE detected_mime
         WHEN 'application/pdf' THEN '.pdf'
         WHEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' THEN '.docx'
         WHEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' THEN '.xlsx'
         WHEN 'application/vnd.openxmlformats-officedocument.presentationml.presentation' THEN '.pptx'
         WHEN 'application/rtf' THEN '.rtf'
         WHEN 'application/epub+zip' THEN '.epub'
         WHEN 'text/csv' THEN '.csv'
         WHEN 'text/markdown' THEN '.md'
         WHEN 'text/plain' THEN '.txt'
         WHEN 'image/png' THEN '.png'
         WHEN 'image/jpeg' THEN '.jpg'
         WHEN 'image/webp' THEN '.webp'
         WHEN 'image/gif' THEN '.gif'
         ELSE ''
       END
 WHERE origin = 'generated' AND download_name = 'generated-file';

ALTER TABLE attachments
  ALTER COLUMN download_name SET NOT NULL,
  ADD CONSTRAINT attachments_download_name_check
      CHECK (length(btrim(download_name)) > 0);

CREATE UNIQUE INDEX attachments_generated_display_name_uq
    ON attachments (display_name) WHERE origin = 'generated';

UPDATE attachments
   SET metadata = jsonb_set(metadata, '{filename}', to_jsonb(download_name))
 WHERE metadata ? 'filename';