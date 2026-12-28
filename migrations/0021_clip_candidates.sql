ALTER TABLE highlight_revisions
  DROP CONSTRAINT highlight_revisions_origin_check;

ALTER TABLE highlight_revisions
  ADD CONSTRAINT highlight_revisions_origin_check
  CHECK (origin IN ('manual', 'import', 'clipyyy'));

ALTER TABLE highlight_revisions
  ADD COLUMN hook_start_ms integer,
  ADD COLUMN last_sentence_end_ms integer,
  ADD COLUMN sentences jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN framing jsonb,
  ADD COLUMN candidate_id text,
  ADD COLUMN selection_run_id text;

ALTER TABLE highlight_revisions
  ADD CONSTRAINT highlight_revisions_sentences_array_check
  CHECK (jsonb_typeof(sentences) = 'array'),
  ADD CONSTRAINT highlight_revisions_framing_object_check
  CHECK (framing IS NULL OR jsonb_typeof(framing) = 'object'),
  ADD CONSTRAINT highlight_revisions_candidate_times_check
  CHECK (
    (hook_start_ms IS NULL OR (hook_start_ms >= start_ms AND
      (punchline_ms IS NULL OR hook_start_ms < punchline_ms))) AND
    (last_sentence_end_ms IS NULL OR
      (last_sentence_end_ms <= end_ms AND
       (punchline_ms IS NULL OR last_sentence_end_ms >= punchline_ms)))
  ),
  ADD CONSTRAINT highlight_revisions_clipyyy_candidate_check
  CHECK (
    origin <> 'clipyyy' OR
    (candidate_id IS NOT NULL AND length(candidate_id) > 0 AND
     selection_run_id IS NOT NULL AND length(selection_run_id) > 0 AND
     hook_start_ms IS NOT NULL AND punchline_ms IS NOT NULL AND
     last_sentence_end_ms IS NOT NULL AND jsonb_array_length(sentences) > 0 AND
     framing IS NOT NULL)
  );
