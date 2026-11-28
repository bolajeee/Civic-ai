-- Shadow-mode visual embeddings from a self-hosted CLIP-family model
-- (docs/ai-models.md, migration path steps 1-3). They are written next to the
-- Vertex vectors in report_visual_embeddings and do NOT feed duplicate scoring
-- yet: the duplicate worker only records what the local model would have said
-- (report_duplicate_candidates.shadow_visual_similarity) so its thresholds can
-- be calibrated before any switch.
--
-- The vector is deliberately unsized. Candidate models differ (CLIP ViT-B/32
-- is 512, SigLIP base is 768), and a model change must not need another
-- migration. Vectors are only ever compared within one model_name, which also
-- guarantees equal sizes. There is no HNSW index: the duplicate query narrows
-- by distance first and then looks vectors up by report, so (report_id,
-- model_name) is the index it needs.
--
-- One row per (media, model): changing the configured model makes backfill
-- queue the whole catalogue again under the new name instead of leaving old
-- reports with vectors from a different space.
CREATE TABLE report_local_visual_embeddings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id UUID NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  media_id UUID NOT NULL REFERENCES report_media(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL
    CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'SKIPPED')),
  model_name VARCHAR(150) NOT NULL,
  model_version VARCHAR(200),
  dimensions SMALLINT CHECK (dimensions IS NULL OR dimensions > 0),
  embedding extensions.vector,
  error_code VARCHAR(100),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (media_id, model_name),
  CHECK ((status = 'COMPLETED') = (embedding IS NOT NULL)),
  CHECK (embedding IS NULL OR extensions.vector_dims(embedding) = dimensions)
);

CREATE TRIGGER update_report_local_visual_embeddings_updated_at
BEFORE UPDATE ON report_local_visual_embeddings
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX report_local_visual_embeddings_queue_idx
  ON report_local_visual_embeddings (next_attempt_at, created_at)
  WHERE status IN ('PENDING', 'PROCESSING');

CREATE INDEX report_local_visual_embeddings_report_idx
  ON report_local_visual_embeddings (report_id, model_name, status);

ALTER TABLE report_local_visual_embeddings ENABLE ROW LEVEL SECURITY;

-- Shadow signal only; the score column still comes from Vertex (or the
-- no-visual fallback weights). The model is stored beside the value because a
-- similarity is meaningless without knowing which vector space produced it.
ALTER TABLE report_duplicate_candidates
  ADD COLUMN shadow_visual_similarity DOUBLE PRECISION,
  ADD COLUMN shadow_visual_model VARCHAR(150);

ALTER TABLE report_duplicate_candidates
  ADD CONSTRAINT report_duplicate_candidates_shadow_visual_check
  CHECK (
    (shadow_visual_similarity IS NULL OR shadow_visual_similarity BETWEEN -1 AND 1)
    AND ((shadow_visual_similarity IS NULL) = (shadow_visual_model IS NULL))
  );

SELECT public.assert_public_tables_have_rls();
