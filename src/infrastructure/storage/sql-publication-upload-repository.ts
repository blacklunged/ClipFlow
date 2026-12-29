import type { Sql } from 'postgres';
import type {
  Publication,
  PublicationAttempt,
} from '../../modules/publications/model.js';
import {
  OAuthError,
  type SocialAccountStatus,
} from '../../modules/publications/oauth.js';
import type { OAuthCredentialCipher } from '../../modules/publications/oauth-repository.js';
import {
  type LoadedPublication,
  type PublicationAttemptFinishedInput,
  type PublicationAttemptStartedInput,
  type PublicationEventInput,
  PublicationUploadError,
  type PublicationUploadRepository,
  type PublicationUploadSession,
} from '../../modules/publications/publication-upload-repository.js';
import type {
  VideoUploadMetadata,
  VideoPrivacyStatus,
} from '../../modules/publications/video-upload-provider.js';

type PublicationRow = {
  id: string;
  account_id: string;
  clip_version_id: string;
  override_id: string | null;
  state: string;
  scheduled_at: Date | string;
  timezone: string;
  external_video_id: string | null;
  published_at: Date | string | null;
  title: string;
  description: string | null;
  tags: unknown;
  category_id: string | null;
  default_language: string | null;
  default_audio_language: string | null;
  privacy_status: string;
  publish_at: Date | string | null;
  self_declared_made_for_kids: boolean;
  contains_synthetic_media: boolean;
  notify_subscribers: boolean;
};

type AttemptRow = {
  id: string;
  publication_id: string;
  attempt_no: number;
  state: string;
  external_video_id: string | null;
  finished_at: Date | string | null;
};

type SessionRow = {
  key_id: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  bytes_uploaded: number;
};

function iso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function tagsFrom(value: unknown): string[] {
  if (!Array.isArray(value))
    throw new PublicationUploadError('PUBLICATION_NOT_FOUND', 'tags');
  const tags: string[] = [];
  for (const tag of value) {
    if (typeof tag !== 'string')
      throw new PublicationUploadError('PUBLICATION_NOT_FOUND', 'tags');
    tags.push(tag);
  }
  return tags;
}

function toMetadata(row: PublicationRow): VideoUploadMetadata {
  return {
    title: row.title,
    description: row.description,
    tags: tagsFrom(row.tags),
    categoryId: row.category_id,
    defaultLanguage: row.default_language,
    defaultAudioLanguage: row.default_audio_language,
    privacyStatus: row.privacy_status as VideoPrivacyStatus,
    publishAtUtc: row.publish_at === null ? null : iso(row.publish_at),
    selfDeclaredMadeForKids: row.self_declared_made_for_kids,
    containsSyntheticMedia: row.contains_synthetic_media,
    notifySubscribers: row.notify_subscribers,
  };
}

function toPublication(row: PublicationRow): Publication {
  return {
    id: row.id,
    accountId: row.account_id,
    clipVersionId: row.clip_version_id,
    overrideId: row.override_id,
    state: row.state as Publication['state'],
    scheduledAtUtc: iso(row.scheduled_at),
    timezone: row.timezone,
    externalVideoId: row.external_video_id,
    publishedAtUtc: row.published_at === null ? null : iso(row.published_at),
    createRevision: 1,
    scheduleRevision: 1,
  };
}

export class SqlPublicationUploadRepository
  implements PublicationUploadRepository
{
  constructor(
    private readonly sql: Sql,
    private readonly cipher: OAuthCredentialCipher,
  ) {}

  async load(publicationId: string): Promise<LoadedPublication | undefined> {
    const rows = await this.sql<PublicationRow[]>`
      select id, account_id, clip_version_id, override_id, state, scheduled_at,
             timezone, external_video_id, published_at, title, description, tags, category_id,
             default_language, default_audio_language, privacy_status,
             publish_at, self_declared_made_for_kids, contains_synthetic_media,
             notify_subscribers
      from publications
      where id = ${publicationId}`;
    const row = rows[0];
    if (!row) return undefined;
    return { publication: toPublication(row), metadata: toMetadata(row) };
  }

  async loadAttempts(
    publicationId: string,
  ): Promise<readonly PublicationAttempt[]> {
    const rows = await this.sql<AttemptRow[]>`
      select id, publication_id, attempt_no, state, external_video_id, finished_at
      from publication_attempts
      where publication_id = ${publicationId}
      order by attempt_no`;
    return rows.map((row) => ({
      id: row.id,
      publicationId: row.publication_id,
      attemptNo: row.attempt_no,
      state: row.state as PublicationAttempt['state'],
      externalVideoId: row.external_video_id,
      finishedAtUtc: row.finished_at === null ? null : iso(row.finished_at),
    }));
  }

  async savePublication(
    publication: Publication,
    nowUtc: string,
  ): Promise<void> {
    const rows = await this.sql`
      update publications
      set state = ${publication.state},
          external_video_id = ${publication.externalVideoId},
          published_at = coalesce(${publication.publishedAtUtc ?? null}, published_at),
          updated_at = ${nowUtc}
      where id = ${publication.id}
      returning id`;
    if (rows.length === 0)
      throw new PublicationUploadError('PUBLICATION_NOT_FOUND', publication.id);
  }

  async saveAttemptStarted(
    input: PublicationAttemptStartedInput,
  ): Promise<void> {
    await this.sql`
      insert into publication_attempts
        (id, publication_id, attempt_no, state, worker_id, lease_until,
         started_at)
      values
        (${input.attempt.id}, ${input.attempt.publicationId},
         ${input.attempt.attemptNo}, 'started', ${input.workerId},
         ${input.leaseUntilUtc}, ${input.startedAtUtc})`;
  }

  async saveAttemptFinished(
    input: PublicationAttemptFinishedInput,
  ): Promise<void> {
    await this.sql`
      update publication_attempts
      set state = ${input.state},
          external_video_id = ${input.externalVideoId},
          failure_code = ${input.failureCode},
          finished_at = ${input.finishedAtUtc},
          updated_at = ${input.finishedAtUtc}
      where id = ${input.attemptId}`;
  }

  async appendEvent(event: PublicationEventInput): Promise<void> {
    await this.sql`
      insert into publication_events
        (id, publication_id, attempt_id, event_type, from_state, to_state,
         actor_id, payload, created_at)
      values
        (${event.id}, ${event.publicationId}, ${event.attemptId},
         ${event.eventType}, ${event.fromState}, ${event.toState},
         ${event.actorId}, ${this.sql.json(event.payload)}, ${event.nowUtc})`;
  }

  async saveUploadSession(input: {
    readonly attemptId: string;
    readonly publicationId: string;
    readonly session: PublicationUploadSession;
    readonly nowUtc: string;
  }): Promise<void> {
    const encrypted = this.cipher.encrypt({
      purpose: 'upload_session',
      recordId: input.attemptId,
      plaintext: input.session.sessionUri,
    });
    await this.sql`
      insert into publication_upload_sessions
        (attempt_id, publication_id, key_id, nonce, ciphertext, bytes_uploaded,
         updated_at)
      values
        (${input.attemptId}, ${input.publicationId}, ${encrypted.keyId},
         ${Buffer.from(encrypted.nonce)}, ${Buffer.from(encrypted.ciphertext)},
         ${input.session.bytesUploaded}, ${input.nowUtc})
      on conflict (attempt_id) do update set
        key_id = excluded.key_id,
        nonce = excluded.nonce,
        ciphertext = excluded.ciphertext,
        bytes_uploaded = excluded.bytes_uploaded,
        updated_at = excluded.updated_at`;
  }

  async loadUploadSession(
    attemptId: string,
  ): Promise<PublicationUploadSession | undefined> {
    const rows = await this.sql<SessionRow[]>`
      select key_id, nonce, ciphertext, bytes_uploaded
      from publication_upload_sessions
      where attempt_id = ${attemptId}`;
    const row = rows[0];
    if (!row) return undefined;
    const sessionUri = this.cipher.decrypt({
      purpose: 'upload_session',
      recordId: attemptId,
      keyId: row.key_id,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
    });
    return { sessionUri, bytesUploaded: Number(row.bytes_uploaded) };
  }

  async clearUploadSession(attemptId: string): Promise<void> {
    await this.sql`
      delete from publication_upload_sessions
      where attempt_id = ${attemptId}`;
  }

  async setAccountStatus(
    accountId: string,
    status: SocialAccountStatus,
    nowUtc: string,
  ): Promise<void> {
    const rows = await this.sql`
      update social_accounts
      set status = ${status}, updated_at = ${nowUtc}
      where id = ${accountId}
      returning id`;
    if (rows.length === 0)
      throw new OAuthError('OAUTH_ACCOUNT_NOT_FOUND', accountId);
  }

  async listScheduledPublicationIdsByAccount(
    accountId: string,
  ): Promise<readonly string[]> {
    const rows = await this.sql<{ id: string }[]>`
      select id from publications
      where account_id = ${accountId} and state = 'scheduled'
      order by scheduled_at, id`;
    return rows.map((row) => row.id);
  }
}
