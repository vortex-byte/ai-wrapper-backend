-- 0024 — ai_models: models that are hidden from the user chat composer
--
-- A hidden model stays active: existing conversations keep using it, and it can still be the
-- configured title model or the image model. It only cannot start a new conversation.
--
-- The column lives beside `status` rather than in `config`, because visibility is a registry
-- attribute (not a provider capability) and `config` is forwarded to the provider adapters.

ALTER TABLE ai_models
   ADD COLUMN visible boolean NOT NULL DEFAULT true;
