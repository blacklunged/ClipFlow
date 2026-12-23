export interface SessionView {
  actorId: string;
  csrfToken: string;
}
export interface WorkView {
  id: string;
  title: string;
  ownerId: string;
  revision: number;
  results: unknown[];
}
export interface ManualResult {
  id: string;
  revision: number;
  kind: 'pipelineStep';
  schemaVersion: 1;
  actorId: string;
  inputRefs: [];
  validationStatus: 'accepted';
  payload: {
    schemaVersion: 1;
    kind: 'pipelineStep';
    id: string;
    workId: string;
    operation: string;
    mode: 'manual';
    status: 'accepted';
    inputRefs: [];
  };
}

export function manualStep(
  workId: string,
  actorId: string,
  operation: string,
  id: string,
): ManualResult {
  if (!operation.trim()) throw new Error('Укажите название операции.');
  return {
    id,
    revision: 1,
    kind: 'pipelineStep',
    schemaVersion: 1,
    actorId,
    inputRefs: [],
    validationStatus: 'accepted',
    payload: {
      schemaVersion: 1,
      kind: 'pipelineStep',
      id,
      workId,
      operation: operation.trim(),
      mode: 'manual',
      status: 'accepted',
      inputRefs: [],
    },
  };
}

export class ClipFlowApi {
  private readonly request: typeof fetch;
  constructor(request: typeof fetch = fetch) {
    this.request = request;
  }
  private async json<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    csrfToken?: string,
  ): Promise<T> {
    const response = await this.request(`/api/v1${path}`, {
      method,
      credentials: 'include',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      let detail = '';
      try {
        const error: unknown = await response.json();
        if (
          error &&
          typeof error === 'object' &&
          'message' in error &&
          typeof error.message === 'string'
        )
          detail = error.message;
      } catch {
        /* Empty response. */
      }
      throw new Error(detail || `API вернул HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
  session(token: string): Promise<SessionView> {
    return this.json('/session', 'POST', { token });
  }
  createWork(title: string, csrfToken: string): Promise<WorkView> {
    return this.json('/works', 'POST', { title }, csrfToken);
  }
  getWork(id: string): Promise<WorkView> {
    return this.json(`/works/${encodeURIComponent(id)}`, 'GET');
  }
  importResult(
    id: string,
    expectedRevision: number,
    result: ManualResult,
    csrfToken: string,
  ): Promise<WorkView> {
    return this.json(
      `/works/${encodeURIComponent(id)}/imports`,
      'POST',
      { expectedRevision, result },
      csrfToken,
    );
  }
  exportWork(id: string, csrfToken: string): Promise<unknown> {
    return this.json(
      `/works/${encodeURIComponent(id)}/exports`,
      'POST',
      {},
      csrfToken,
    );
  }
}
