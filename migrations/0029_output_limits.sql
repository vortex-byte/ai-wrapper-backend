-- 0029 — raise the default output ceiling
--
-- The 4096 default truncated long answers before the model could finish.
-- The ceiling is a cap, not a target, so raising it costs nothing for short
-- answers. Room-aware budgeting trims it when context or quota is tight.

UPDATE ai_models m
   SET default_max_output_tokens = LEAST(m.max_output_tokens, 32768)
  FROM ai_providers p
 WHERE m.provider_id = p.id
   AND (p.key = 'anthropic' OR m.api_model_id LIKE 'claude-%')
   AND m.default_max_output_tokens < LEAST(m.max_output_tokens, 32768);

UPDATE quota_policies
   SET max_output_tokens_per_request = 32768,
       updated_at = now()
 WHERE scope = 'global'
   AND (max_output_tokens_per_request IS NULL OR max_output_tokens_per_request < 32768);
