import type {
  ClipFlowApi,
  RenderCaptionReference,
  RenderInput,
  UploadRole,
  UploadSessionView,
  WorkArtifactView,
  WorkView,
} from './api.js';
import { montageHasAudio } from './montage-presets.js';
import { recognitionAutomaticStartAvailable } from './recognition.js';

export const MONTAGE_WAIT_MS = 15 * 60 * 1000;

interface UploadAttempt {
  file: File;
  session?: UploadSessionView;
  artifact?: WorkArtifactView;
}

export class MontageRun {
  work?: WorkView;
  private uploads = new Map<string, UploadAttempt>();
  private recognitionKey = crypto.randomUUID();
  private imported?: { file: File; captions: RenderCaptionReference };
  private renderAttempts = new Map<string, string>();

  async upload(
    api: ClipFlowApi,
    workId: string,
    csrfToken: string,
    slot: string,
    file: File,
    role: UploadRole,
    onProgress: (percentage: number) => void,
  ): Promise<WorkArtifactView> {
    let attempt = this.uploads.get(slot);
    if (!attempt || attempt.file !== file) {
      attempt = { file };
      this.uploads.set(slot, attempt);
    }
    if (attempt.artifact) return attempt.artifact;
    const upload = attempt;
    const { run } = await api.uploadFileBackground(
      workId,
      file,
      role,
      csrfToken,
      {
        session: upload.session,
        pollIntervalMs: 1000,
        timeoutMs: MONTAGE_WAIT_MS,
        onProgress: (session) => {
          upload.session = session;
          onProgress(
            Math.round((session.receivedBytes / session.sizeBytes) * 100),
          );
        },
      },
    );
    if (run.status !== 'succeeded') {
      upload.session = undefined;
      throw new Error(
        `Файл «${file.name}» не принят (${run.steps[0]?.latestAttempt?.failureCode ?? run.status}).`,
      );
    }
    const artifactId = run.steps[0]?.acceptedResultRef?.id;
    const artifacts = await api.listArtifacts(workId);
    upload.artifact = artifacts.find(
      ({ artifact, link }) => artifact.id === artifactId && link.role === role,
    );
    if (!upload.artifact)
      throw new Error(`Файл «${file.name}» не найден в работе.`);
    return upload.artifact;
  }

  async captions(
    api: ClipFlowApi,
    workId: string,
    csrfToken: string,
    source: WorkArtifactView,
    file: File | null,
    timeoutMs = MONTAGE_WAIT_MS,
  ): Promise<RenderCaptionReference | null> {
    if (file) {
      if (this.imported?.file === file) return this.imported.captions;
      const transcript = await api.importTranscript(
        workId,
        {
          format: 'srt',
          content: await file.text(),
          timeBase: 'source',
          audioArtifactId: source.artifact.id,
        },
        csrfToken,
      );
      const captions = {
        transcriptId: transcript.id,
        revision: transcript.revision,
      };
      this.imported = { file, captions };
      return captions;
    }
    if (!montageHasAudio(source)) return null;

    const selection = {
      sourceArtifactId: source.artifact.id,
      mode: 'full',
    } as const;
    const plan = await api.getRecognitionPlan(workId, selection);
    if (!recognitionAutomaticStartAvailable(plan))
      throw new Error('Автоматические титры недоступны. Загрузите файл SRT.');

    let { operation } = await api.executeRecognition(
      workId,
      selection,
      csrfToken,
      this.recognitionKey,
    );
    const deadline = Date.now() + timeoutMs;
    while (['pending', 'queued', 'running'].includes(operation.status)) {
      if (Date.now() >= deadline)
        throw new Error(
          'Распознавание ещё выполняется. Повторите запуск, чтобы продолжить ожидание.',
        );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      operation = await api.getRecognitionOperation(workId, operation.id);
    }
    if (operation.status !== 'succeeded') {
      this.recognitionKey = crypto.randomUUID();
      throw new Error(
        `Титры не готовы (${operation.error?.code ?? operation.status}). Повторите попытку или загрузите SRT.`,
      );
    }
    if (operation.resultState === 'empty') return null;
    if (operation.resultState !== 'complete' || !operation.resultRef) {
      this.recognitionKey = crypto.randomUUID();
      throw new Error(
        'В расшифровке остались неполное покрытие или конфликты таймкодов. Можно загрузить готовый SRT.',
      );
    }
    return operation.resultRef;
  }

  async render(
    api: ClipFlowApi,
    workId: string,
    csrfToken: string,
    input: RenderInput,
  ): Promise<WorkArtifactView> {
    const parameters = JSON.stringify(input);
    const key = this.renderAttempts.get(parameters) ?? crypto.randomUUID();
    this.renderAttempts.set(parameters, key);
    const { run } = await api.renderClipBackground(
      workId,
      { ...input, idempotencyKey: key },
      csrfToken,
      { pollIntervalMs: 1000, timeoutMs: MONTAGE_WAIT_MS },
    );
    if (run.status !== 'succeeded') {
      this.renderAttempts.delete(parameters);
      throw new Error(
        `Экспорт не завершён (${run.steps[0]?.latestAttempt?.failureCode ?? run.status}).`,
      );
    }
    const artifacts = await api.listArtifacts(workId);
    const accepted = artifacts.find(
      ({ artifact, link }) =>
        artifact.id === run.steps[0]?.acceptedResultRef?.id &&
        link.origin === 'render' &&
        link.originRef === `render:key:${key}`,
    );
    if (!accepted) throw new Error('Принятый MP4 не найден в работе.');
    return accepted;
  }
}
