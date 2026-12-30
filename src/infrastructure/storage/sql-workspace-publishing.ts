import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';

export interface WorkspaceChannel {
  id: string;
  platform: string;
  displayName: string;
  status: string;
  channelUrl: string;
  currentCampaign: string | null;
  publicationCount: number;
  metrics: null;
  metricsUpdatedAt: null;
}

export interface ArtifactBytesRemover {
  removeAcceptedArtifact(artifactId: string): Promise<void>;
}

export interface ManualPublication {
  id: string;
  versionId: string;
  accountId: string;
  channelName: string;
  channelUrl: string;
  publishedUrl: string;
  publishedAt: string;
  title: string;
  campaign: string | null;
  mediaRemoved: boolean;
  origin: 'manual' | 'platform';
}

export class WorkspacePublishingError extends Error {
  constructor(
    readonly code:
      | 'CHANNEL_NOT_FOUND'
      | 'INVALID_CHANNEL'
      | 'CLIP_NOT_FOUND'
      | 'CLIP_NOT_APPROVED'
      | 'CLIP_MEDIA_REMOVED'
      | 'INVALID_PUBLICATION'
      | 'PUBLICATION_NOT_FOUND'
      | 'MEDIA_REMOVED'
      | 'MEDIA_REMOVAL_CONFLICT',
  ) {
    super(code);
  }
}

function parseHttpUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048)
    throw new WorkspacePublishingError('INVALID_PUBLICATION');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new WorkspacePublishingError('INVALID_PUBLICATION');
  }
  if (
    !['https:', 'http:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.href.length > 2048
  )
    throw new WorkspacePublishingError('INVALID_PUBLICATION');
  return parsed.href;
}

export class SqlWorkspacePublishing {
  constructor(private readonly sql: Sql) {}

  async listChannels(): Promise<WorkspaceChannel[]> {
    const rows = await this.sql<
      {
        id: string;
        platform: string;
        externalChannelId: string;
        displayName: string;
        status: string;
        channelUrl: string | null;
        currentCampaign: string | null;
        publicationCount: number;
      }[]
    >`
      select a.id, a.platform, a.external_channel_id as "externalChannelId",
        a.display_name as "displayName", a.status, a.channel_url as "channelUrl",
        a.current_campaign as "currentCampaign",
        (select count(*)::integer from manual_publications mp where mp.account_id = a.id) +
        (select count(*)::integer from publications p where p.account_id = a.id and p.state = 'published')
          as "publicationCount"
      from social_accounts a
      group by a.id
      order by lower(a.display_name), a.id`;
    return rows.map((row) => ({
      id: row.id,
      platform: row.platform,
      displayName: row.displayName,
      status: row.status,
      channelUrl:
        row.channelUrl ??
        `https://www.youtube.com/channel/${encodeURIComponent(row.externalChannelId)}`,
      currentCampaign: row.currentCampaign,
      publicationCount: row.publicationCount,
      metrics: null,
      metricsUpdatedAt: null,
    }));
  }

  async createChannel(input: {
    externalChannelId: string;
    displayName: string;
    channelUrl: string | null;
  }): Promise<WorkspaceChannel> {
    const externalChannelId = input.externalChannelId.trim();
    const displayName = input.displayName.trim();
    if (
      !externalChannelId ||
      externalChannelId.length > 128 ||
      [...externalChannelId].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      }) ||
      !displayName ||
      displayName.length > 200 ||
      [...displayName].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      })
    )
      throw new WorkspacePublishingError('INVALID_CHANNEL');
    let channelUrl: string | null = null;
    if (input.channelUrl?.trim()) {
      try {
        channelUrl = parseHttpUrl(input.channelUrl.trim());
      } catch {
        throw new WorkspacePublishingError('INVALID_CHANNEL');
      }
    }
    await this.sql`
      insert into social_accounts
        (id, platform, external_channel_id, display_name, status, channel_url)
      values
        (${randomUUID()}, 'youtube', ${externalChannelId}, ${displayName},
         'authorization_required', ${channelUrl})
      on conflict (platform, external_channel_id) do nothing`;
    const rows = await this.sql<{ id: string }[]>`
      select id from social_accounts
      where platform = 'youtube' and external_channel_id = ${externalChannelId}`;
    const created = rows[0]
      ? (await this.listChannels()).find((item) => item.id === rows[0]?.id)
      : undefined;
    if (!created) throw new WorkspacePublishingError('CHANNEL_NOT_FOUND');
    return created;
  }

  async updateChannel(
    accountId: string,
    input: { channelUrl: string | null; currentCampaign: string | null },
  ): Promise<WorkspaceChannel> {
    const channelUrl =
      input.channelUrl === null ? null : parseHttpUrl(input.channelUrl);
    const campaign = input.currentCampaign?.trim() || null;
    if (
      campaign &&
      (campaign.length > 200 ||
        [...campaign].some((character) => {
          const code = character.charCodeAt(0);
          return code <= 0x1f || code === 0x7f;
        }))
    )
      throw new WorkspacePublishingError('INVALID_PUBLICATION');
    const rows = await this.sql.begin(async (tx) => {
      return tx`
        update social_accounts
        set channel_url = ${channelUrl}, current_campaign = ${campaign}, updated_at = now()
        where id = ${accountId}
        returning id`;
    });
    if (!rows[0]) throw new WorkspacePublishingError('CHANNEL_NOT_FOUND');
    const channel = (await this.listChannels()).find(
      (item) => item.id === accountId,
    );
    if (!channel) throw new WorkspacePublishingError('CHANNEL_NOT_FOUND');
    return channel;
  }

  async listManualPublications(
    actorId: string,
    filter: { accountId?: string; versionId?: string } = {},
  ): Promise<ManualPublication[]> {
    const rows = await this.sql<
      {
        id: string;
        versionId: string;
        accountId: string;
        channelName: string;
        channelUrl: string | null;
        externalChannelId: string;
        publishedUrl: string;
        publishedAt: Date | string;
        title: string;
        campaign: string | null;
        mediaRemoved: boolean;
        origin: 'manual' | 'platform';
      }[]
    >`
      select mp.id, mp.clip_version_id as "versionId", mp.account_id as "accountId",
        a.display_name as "channelName", a.channel_url as "channelUrl",
        a.external_channel_id as "externalChannelId", mp.published_url as "publishedUrl",
        mp.published_at as "publishedAt", mp.title_snapshot as title,
        mp.campaign_snapshot as campaign,
        (removed.version_id is not null) as "mediaRemoved",
        'manual'::text as origin
      from manual_publications mp
      join social_accounts a on a.id = mp.account_id
      join clip_versions v on v.id = mp.clip_version_id
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      left join clip_version_media_removals removed on removed.version_id = v.id
      where (${filter.accountId ?? null}::text is null or mp.account_id = ${filter.accountId ?? null})
        and (${filter.versionId ?? null}::text is null or mp.clip_version_id = ${filter.versionId ?? null})
      UNION ALL
      select p.id, p.clip_version_id as "versionId", p.account_id as "accountId",
        a.display_name as "channelName", a.channel_url as "channelUrl",
        a.external_channel_id as "externalChannelId",
        'https://www.youtube.com/watch?v=' || p.external_video_id as "publishedUrl",
        p.published_at as "publishedAt", p.title, null::text as campaign,
        (removed.version_id is not null) as "mediaRemoved",
        'platform'::text as origin
      from publications p
      join social_accounts a on a.id = p.account_id
      join clip_versions v on v.id = p.clip_version_id
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      left join clip_version_media_removals removed on removed.version_id = v.id
      where p.state = 'published' and p.published_at is not null
        and (${filter.accountId ?? null}::text is null or p.account_id = ${filter.accountId ?? null})
        and (${filter.versionId ?? null}::text is null or p.clip_version_id = ${filter.versionId ?? null})
      order by "publishedAt" desc, id desc`;
    return rows.map((row) => ({
      id: row.id,
      versionId: row.versionId,
      accountId: row.accountId,
      channelName: row.channelName,
      channelUrl:
        row.channelUrl ??
        `https://www.youtube.com/channel/${encodeURIComponent(row.externalChannelId)}`,
      publishedUrl: row.publishedUrl,
      publishedAt: new Date(row.publishedAt).toISOString(),
      title: row.title,
      campaign: row.campaign,
      mediaRemoved: row.mediaRemoved,
      origin: row.origin,
    }));
  }

  async createManualPublication(
    actorId: string,
    input: {
      versionId: string;
      accountId: string;
      publishedUrl: string;
      publishedAt: string;
    },
  ): Promise<ManualPublication> {
    const publishedUrl = parseHttpUrl(input.publishedUrl);
    const publishedAt = new Date(input.publishedAt);
    if (
      !Number.isFinite(publishedAt.valueOf()) ||
      publishedAt.valueOf() > Date.now()
    )
      throw new WorkspacePublishingError('INVALID_PUBLICATION');
    const id = randomUUID();
    try {
      await this.sql.begin(async (tx) => {
        const channel =
          await tx`select 1 from social_accounts where id = ${input.accountId}`;
        if (!channel[0])
          throw new WorkspacePublishingError('CHANNEL_NOT_FOUND');
        const [version] = await tx<
          {
            id: string;
            title: string;
            campaign: string | null;
            approved: boolean;
            removed: boolean;
          }[]
        >`
          select v.id, v.filename as title,
            a.current_campaign as campaign,
            (r.decision = 'approved') as approved,
            (m.version_id is not null) as removed
          from clip_versions v
          join works w on w.id = v.work_id and w.owner_id = ${actorId}
          left join clip_reviews r on r.version_id = v.id
          left join clip_version_media_removals m on m.version_id = v.id
          cross join lateral (
            select current_campaign from social_accounts where id = ${input.accountId}
          ) a
          where v.id = ${input.versionId}
          for update of v`;
        if (!version) throw new WorkspacePublishingError('CLIP_NOT_FOUND');
        const [existing] = await tx<{ id: string }[]>`
          select id from manual_publications
          where clip_version_id = ${input.versionId}
            and account_id = ${input.accountId} and published_url = ${publishedUrl}`;
        if (existing) return;
        if (!version.approved)
          throw new WorkspacePublishingError('CLIP_NOT_APPROVED');
        const [removal] = await tx`
          select 1 from clip_version_media_removals
          where version_id = ${input.versionId}`;
        if (version.removed || removal)
          throw new WorkspacePublishingError('CLIP_MEDIA_REMOVED');
        await tx`
          insert into manual_publications
            (id, clip_version_id, account_id, published_url, published_at,
             title_snapshot, campaign_snapshot, created_by)
          values
            (${id}, ${version.id}, ${input.accountId}, ${publishedUrl}, ${publishedAt},
             ${version.title}, ${version.campaign}, ${actorId})
          on conflict (clip_version_id, account_id, published_url) do nothing`;
      });
    } catch (error) {
      if (error instanceof WorkspacePublishingError) throw error;
      if ((error as { code?: string }).code === '23503')
        throw new WorkspacePublishingError('CHANNEL_NOT_FOUND');
      throw error;
    }
    const created = (
      await this.listManualPublications(actorId, { versionId: input.versionId })
    ).find(
      (item) =>
        item.accountId === input.accountId &&
        item.publishedUrl === publishedUrl,
    );
    if (!created) throw new WorkspacePublishingError('PUBLICATION_NOT_FOUND');
    return created;
  }

  async removeClipMedia(
    actorId: string,
    versionId: string,
    remover: ArtifactBytesRemover,
  ): Promise<{
    versionId: string;
    artifactId: string;
    removedAt: string;
    sharedObjectRetained: boolean;
    status: 'detached' | 'deleted';
  }> {
    const prepared = await this.sql.begin(async (tx) => {
      const [version] = await tx<
        {
          versionId: string;
          artifactId: string;
          sha256: string;
          linkId: string;
          approved: boolean;
        }[]
      >`
        select v.id as "versionId", v.artifact_id as "artifactId",
          v.sha256, v.link_id as "linkId", (r.decision = 'approved') as approved
        from clip_versions v
        join works w on w.id = v.work_id and w.owner_id = ${actorId}
        join artifacts a on a.id = v.artifact_id
        left join clip_reviews r on r.version_id = v.id
        where v.id = ${versionId}
        for update of v, a`;
      if (!version) throw new WorkspacePublishingError('CLIP_NOT_FOUND');
      if (!version.approved)
        throw new WorkspacePublishingError('CLIP_NOT_APPROVED');
      const [existing] = await tx<
        {
          status: 'detached' | 'pending' | 'deleted';
          removedAt: Date;
          artifactId: string;
        }[]
      >`
        select status, removed_at as "removedAt", artifact_id as "artifactId"
        from clip_version_media_removals where version_id = ${versionId}
        for update`;
      if (existing?.status === 'detached' || existing?.status === 'deleted')
        return {
          ...existing,
          sharedObjectRetained: existing.status === 'detached',
        };
      if (!existing) {
        const [activeReferences] = await tx<{ active: boolean }[]>`
          select (
            exists(
              select 1 from pipeline_steps s
              where s.status in ('pending', 'queued', 'running', 'waiting_manual', 'waiting_review')
                and s.input_refs @> ${tx.json([{ id: version.artifactId }])}
            ) or exists(
              select 1 from publications p
              where p.clip_version_id = ${versionId}
                and p.state in ('scheduled', 'uploading', 'processing', 'reconcile_required')
            ) or exists(
              select 1 from workspace_runs r
              where r.status in ('recognizing', 'selecting', 'ready', 'rendering')
                and (
                  r.source_artifact_id = ${version.artifactId}
                  or r.preset_snapshot @> ${tx.json({ preset: { layers: [{ artifactId: version.artifactId }] } })}
                  or r.preset_snapshot @> ${tx.json({ preset: { audioMix: { music: { artifactId: version.artifactId } } } })}
                  or r.settings @> ${tx.json({ layers: [{ artifactId: version.artifactId }] })}
                )
            ) or exists(
              select 1 from workspace_run_scenes s
              join workspace_runs r on r.id = s.run_id
              where s.status in ('queued', 'rendering')
                and (
                  s.artifact_id = ${version.artifactId}
                  or s.overrides @> ${tx.json({ layers: [{ artifactId: version.artifactId }] })}
                  or s.overrides @> ${tx.json({ audioMix: { music: { artifactId: version.artifactId } } })}
                )
            )
          ) as active`;
        if (activeReferences?.active)
          throw new WorkspacePublishingError('MEDIA_REMOVAL_CONFLICT');
        const [otherReferences] = await tx<{ used: boolean }[]>`
          select (
            exists(select 1 from work_artifacts where artifact_id = ${version.artifactId} and id <> ${version.linkId}) or
            exists(select 1 from sources where artifact_id = ${version.artifactId}) or
            exists(select 1 from remote_imports where artifact_id = ${version.artifactId}) or
            exists(select 1 from media_previews where source_artifact_id = ${version.artifactId}) or
            exists(select 1 from upload_sessions where artifact_id = ${version.artifactId}) or
            exists(select 1 from render_batch_items where artifact_id = ${version.artifactId}) or
            exists(
              select 1 from render_presets preset
              where preset.snapshot @> ${tx.json({ preset: { layers: [{ artifactId: version.artifactId }] } })}
                or preset.snapshot @> ${tx.json({ preset: { audioMix: { music: { artifactId: version.artifactId } } } })}
            ) or
            exists(
              select 1 from workspace_runs r
              where r.source_artifact_id = ${version.artifactId}
                or r.preset_snapshot @> ${tx.json({ preset: { layers: [{ artifactId: version.artifactId }] } })}
                or r.preset_snapshot @> ${tx.json({ preset: { audioMix: { music: { artifactId: version.artifactId } } } })}
                or r.settings @> ${tx.json({ layers: [{ artifactId: version.artifactId }] })}
                or r.settings @> ${tx.json({ audioMix: { music: { artifactId: version.artifactId } } })}
            ) or
            exists(
              select 1 from workspace_run_scenes s
              where s.overrides @> ${tx.json({ layers: [{ artifactId: version.artifactId }] })}
                or s.overrides @> ${tx.json({ audioMix: { music: { artifactId: version.artifactId } } })}
            ) or
            exists(select 1 from clip_versions where artifact_id = ${version.artifactId} and id <> ${versionId}) or
            exists(select 1 from manual_results where input_refs @> ${tx.json([{ kind: 'artifact', id: version.artifactId }])})
          ) as used`;
        const sharedObjectRetained = Boolean(otherReferences?.used);
        const [created] = await tx<
          {
            status: 'detached' | 'pending';
            removedAt: Date;
            artifactId: string;
          }[]
        >`
          insert into clip_version_media_removals
            (version_id, artifact_id, sha256, actor_id, status, reason)
          values (${versionId}, ${version.artifactId}, ${version.sha256}, ${actorId},
            ${sharedObjectRetained ? 'detached' : 'pending'},
            ${sharedObjectRetained ? 'shared_reference' : 'final_object'})
          returning status, removed_at as "removedAt", artifact_id as "artifactId"`;
        return { ...created, sharedObjectRetained };
      }
      return { ...existing, sharedObjectRetained: false };
    });

    if (prepared.status === 'detached')
      return {
        versionId,
        artifactId: prepared.artifactId,
        removedAt: prepared.removedAt.toISOString(),
        sharedObjectRetained: true,
        status: 'detached',
      };
    if (prepared.status === 'pending') {
      await remover.removeAcceptedArtifact(prepared.artifactId);
      const [completed] = await this.sql.begin(async (tx) => {
        await tx`select id from artifacts where id = ${prepared.artifactId} for update`;
        return tx<{ removedAt: Date }[]>`
          update clip_version_media_removals
          set status = 'deleted'
          where version_id = ${versionId} and artifact_id = ${prepared.artifactId}
            and status = 'pending'
          returning removed_at as "removedAt"`;
      });
      return {
        versionId,
        artifactId: prepared.artifactId,
        removedAt: (completed?.removedAt ?? prepared.removedAt).toISOString(),
        sharedObjectRetained: false,
        status: 'deleted',
      };
    }
    return {
      versionId,
      artifactId: prepared.artifactId,
      removedAt: prepared.removedAt.toISOString(),
      sharedObjectRetained: prepared.sharedObjectRetained,
      status: prepared.status,
    };
  }
}
