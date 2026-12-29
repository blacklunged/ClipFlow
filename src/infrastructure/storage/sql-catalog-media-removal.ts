import type { Sql } from 'postgres';

export class CatalogMediaRemovalError extends Error {
  constructor(readonly code: 'MEDIA_NOT_FOUND' | 'MEDIA_IN_USE') {
    super(code);
  }
}

export class SqlCatalogMediaRemoval {
  constructor(
    private readonly sql: Sql,
    private readonly removeBytes: (artifactId: string) => Promise<void>,
  ) {}

  async remove(actorId: string, artifactId: string) {
    const status = await this.sql.begin(async (tx) => {
      const [asset] = await tx<{ linkId: string; sha256: string }[]>`
        select wa.id as "linkId", a.sha256
        from work_artifacts wa
        join works w on w.id = wa.work_id and w.owner_id = ${actorId}
        join artifacts a on a.id = wa.artifact_id and a.validation_status = 'accepted'
        where a.id = ${artifactId} and wa.role in ('video', 'image', 'audio')
        order by wa.created_at, wa.id
        limit 1 for update of a`;
      if (!asset) throw new CatalogMediaRemovalError('MEDIA_NOT_FOUND');
      const [previous] = await tx<{ status: 'pending' | 'deleted' }[]>`
        select status from catalog_media_removals
        where artifact_id = ${artifactId} and actor_id = ${actorId}`;
      if (previous) return previous.status;
      const ref = tx.json([{ artifactId }]);
      const input = tx.json([{ id: artifactId }]);
      const vars = tx.json({ id: artifactId });
      const [references] = await tx<{ used: boolean }[]>`
        select (
          exists(select 1 from work_artifacts where artifact_id = ${artifactId} and id <> ${asset.linkId}) or
          exists(select 1 from sources where artifact_id = ${artifactId}) or
          exists(select 1 from remote_imports where artifact_id = ${artifactId}) or
          exists(select 1 from render_batch_items where artifact_id = ${artifactId}) or
          exists(select 1 from highlight_revisions where source_artifact_id = ${artifactId}) or
          exists(select 1 from workspace_runs where source_artifact_id = ${artifactId} or settings->'layers' @> ${ref}) or
          exists(select 1 from workspace_run_scenes where overrides->'layers' @> ${ref}) or
          exists(select 1 from manual_results where input_refs @> ${input}
            or jsonb_path_exists(payload, '$.** ? (@ == $id)', ${vars})) or
          exists(select 1 from clip_versions where artifact_id = ${artifactId}
            or jsonb_path_exists(snapshot, '$.** ? (@ == $id)', ${vars})) or
          exists(select 1 from render_presets
            where snapshot->'preset'->'layers' @> ${ref}
               or snapshot->'preset'->'audioMix'->'music'->>'artifactId' = ${artifactId}) or
          exists(select 1 from pipeline_steps where status in
            ('pending', 'queued', 'running', 'waiting_manual', 'waiting_review')
            and input_refs @> ${input})
        ) as used`;
      if (references.used) throw new CatalogMediaRemovalError('MEDIA_IN_USE');
      await tx`
        insert into catalog_media_removals (artifact_id, link_id, actor_id, sha256, status)
        values (${artifactId}, ${asset.linkId}, ${actorId}, ${asset.sha256}, 'pending')`;
      return 'pending';
    });
    if (status === 'pending') {
      await this.removeBytes(artifactId);
      await this.sql`
        update catalog_media_removals set status = 'deleted'
        where artifact_id = ${artifactId} and actor_id = ${actorId} and status = 'pending'`;
    }
    return { artifactId, status: 'deleted' as const };
  }
}
