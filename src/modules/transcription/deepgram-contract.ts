export const DEEPGRAM_ASR_CONTRACT_VERSION = 'deepgram-contract-v1';

export const DEEPGRAM_PRICING = {
  checkedAt: '2026-12-26',
  currency: 'USD',
  basis: 'Deepgram Nova-3 pre-recorded Pay as you go',
  ratesMicrosPerMinute: {
    ru: 4300n,
    multi: 5200n,
  },
  ratesUsdPerMinute: {
    ru: '0.0043',
    multi: '0.0052',
  },
} as const;

export const DEEPGRAM_ASR_CONTRACT = {
  endpoint: 'https://api.deepgram.com/v1/listen',
  model: 'nova-3',
  language: 'ru',
  multilingualLanguage: 'multi',
  request: {
    method: 'POST',
    authorizationHeader: 'Authorization',
    authorizationScheme: 'Token',
    contentType: 'audio/wav',
    smartFormat: true,
    utterances: true,
    utteranceSplitSeconds: 0.8,
    mipOptOut: true,
  },
  limits: {
    maxFileSizeGb: 2,
    preRecordedConcurrency: 50,
    providerProcessingTimeoutMs: 10 * 60 * 1000,
  },
} as const;

export interface DeepgramWord {
  word: string;
  start: number;
  end: number;
  confidence: number;
  punctuated_word?: string;
  language?: string;
  speaker?: number;
  speaker_confidence?: number;
}

export interface DeepgramUtterance {
  start: number;
  end: number;
  confidence: number;
  channel: number;
  transcript: string;
  words: DeepgramWord[];
  id?: string;
  speaker?: number;
  languages?: string[];
}

export interface DeepgramModelInfo {
  name?: string;
  version?: string;
  arch?: string;
}

export interface DeepgramMetadata {
  transaction_key?: string;
  request_id: string;
  sha256: string;
  created: string;
  duration: number;
  channels: number;
  models: string[];
  model_info: Record<string, DeepgramModelInfo>;
  tags?: string[];
  diarize_info?: {
    model_uuid: string;
    arch: string;
  };
}

export interface DeepgramAlternative {
  transcript: string;
  confidence?: number;
  words?: DeepgramWord[];
  languages?: string[];
  languages_hinted?: string[];
}

export interface DeepgramResponse {
  metadata: DeepgramMetadata;
  results: {
    channels: Array<{ alternatives: DeepgramAlternative[] }>;
    utterances?: DeepgramUtterance[];
  };
}

export type DeepgramInspectionState = 'complete' | 'partial' | 'empty';

export type DeepgramInspectionIssue =
  'MISSING_WORDS' | 'MISSING_UTTERANCES' | 'TRANSCRIPT_WORDS_MISMATCH';

export interface DeepgramResponseInspection {
  state: DeepgramInspectionState;
  metadata: DeepgramMetadata;
  transcript: string;
  confidence: number | null;
  words: DeepgramWord[];
  utterances: DeepgramUtterance[];
  issues: DeepgramInspectionIssue[];
}

export class DeepgramContractError extends Error {
  readonly code = 'INVALID_DEEPGRAM_RESPONSE';

  constructor(readonly field: string) {
    super(`INVALID_DEEPGRAM_RESPONSE: ${field}`);
  }
}

function invalid(field: string): never {
  throw new DeepgramContractError(field);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid(field);
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string') invalid(field);
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  const result = string(value, field);
  if (result.length === 0) invalid(field);
  return result;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(field);
  return value;
}

function nonNegativeNumber(value: unknown, field: string): number {
  const result = finiteNumber(value, field);
  if (result < 0) invalid(field);
  return result;
}

function confidence(value: unknown, field: string): number {
  const result = finiteNumber(value, field);
  if (result < 0 || result > 1) invalid(field);
  return result;
}

function safeInteger(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) invalid(field);
  return value as number;
}

function optionalNonEmptyString(
  value: unknown,
  field: string,
): string | undefined {
  return value === undefined ? undefined : nonEmptyString(value, field);
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((item, index) => nonEmptyString(item, `${field}.${index}`));
}

function parseWord(value: unknown, field: string): DeepgramWord {
  const record = object(value, field);
  const start = nonNegativeNumber(record.start, `${field}.start`);
  const end = nonNegativeNumber(record.end, `${field}.end`);
  if (end < start) invalid(`${field}.end`);

  const word: DeepgramWord = {
    word: nonEmptyString(record.word, `${field}.word`),
    start,
    end,
    confidence: confidence(record.confidence, `${field}.confidence`),
  };
  const punctuatedWord = optionalNonEmptyString(
    record.punctuated_word,
    `${field}.punctuated_word`,
  );
  if (punctuatedWord !== undefined) word.punctuated_word = punctuatedWord;
  const language = optionalNonEmptyString(record.language, `${field}.language`);
  if (language !== undefined) word.language = language;
  if (record.speaker !== undefined)
    word.speaker = safeInteger(record.speaker, `${field}.speaker`);
  if (record.speaker_confidence !== undefined)
    word.speaker_confidence = confidence(
      record.speaker_confidence,
      `${field}.speaker_confidence`,
    );
  return word;
}

function parseWords(value: unknown, field: string): DeepgramWord[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((item, index) => parseWord(item, `${field}.${index}`));
}

function parseUtterance(value: unknown, field: string): DeepgramUtterance {
  const record = object(value, field);
  const start = nonNegativeNumber(record.start, `${field}.start`);
  const end = nonNegativeNumber(record.end, `${field}.end`);
  if (end < start) invalid(`${field}.end`);
  if (!Array.isArray(record.words)) invalid(`${field}.words`);

  const utterance: DeepgramUtterance = {
    start,
    end,
    confidence: confidence(record.confidence, `${field}.confidence`),
    channel: safeInteger(record.channel, `${field}.channel`),
    transcript: string(record.transcript, `${field}.transcript`),
    words: parseWords(record.words, `${field}.words`),
  };
  const id = optionalNonEmptyString(record.id, `${field}.id`);
  if (id !== undefined) utterance.id = id;
  if (record.speaker !== undefined)
    utterance.speaker = safeInteger(record.speaker, `${field}.speaker`);
  if (record.languages !== undefined)
    utterance.languages = stringArray(record.languages, `${field}.languages`);
  return utterance;
}

function parseUtterances(value: unknown, field: string): DeepgramUtterance[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(field);
  return value.map((item, index) => parseUtterance(item, `${field}.${index}`));
}

function parseModelInfo(
  value: unknown,
  field: string,
): Record<string, DeepgramModelInfo> {
  const record = object(value, field);
  const entries = Object.entries(record);
  if (entries.length === 0) invalid(field);
  const result: Record<string, DeepgramModelInfo> = {};
  for (const [modelId, rawInfo] of entries) {
    const itemField = `${field}.${modelId}`;
    const info = object(rawInfo, itemField);
    const parsed: DeepgramModelInfo = {};
    const name = optionalNonEmptyString(info.name, `${itemField}.name`);
    if (name !== undefined) parsed.name = name;
    const version = optionalNonEmptyString(
      info.version,
      `${itemField}.version`,
    );
    if (version !== undefined) parsed.version = version;
    const arch = optionalNonEmptyString(info.arch, `${itemField}.arch`);
    if (arch !== undefined) parsed.arch = arch;
    result[modelId] = parsed;
  }
  return result;
}

function parseMetadata(value: unknown): DeepgramMetadata {
  const record = object(value, 'metadata');
  const metadata: DeepgramMetadata = {
    request_id: nonEmptyString(record.request_id, 'metadata.request_id'),
    sha256: nonEmptyString(record.sha256, 'metadata.sha256'),
    created: nonEmptyString(record.created, 'metadata.created'),
    duration: nonNegativeNumber(record.duration, 'metadata.duration'),
    channels: safeInteger(record.channels, 'metadata.channels', 1),
    models: stringArray(record.models, 'metadata.models'),
    model_info: parseModelInfo(record.model_info, 'metadata.model_info'),
  };
  if (!/^[a-f0-9]{64}$/.test(metadata.sha256)) invalid('metadata.sha256');
  if (!Number.isFinite(Date.parse(metadata.created)))
    invalid('metadata.created');
  if (metadata.models.length === 0) invalid('metadata.models');
  const transactionKey = optionalNonEmptyString(
    record.transaction_key,
    'metadata.transaction_key',
  );
  if (transactionKey !== undefined) metadata.transaction_key = transactionKey;
  if (record.tags !== undefined)
    metadata.tags = stringArray(record.tags, 'metadata.tags');
  if (record.diarize_info !== undefined) {
    const info = object(record.diarize_info, 'metadata.diarize_info');
    metadata.diarize_info = {
      model_uuid: nonEmptyString(
        info.model_uuid,
        'metadata.diarize_info.model_uuid',
      ),
      arch: nonEmptyString(info.arch, 'metadata.diarize_info.arch'),
    };
  }
  return metadata;
}

function parseAlternative(value: unknown, field: string): DeepgramAlternative {
  const record = object(value, field);
  const alternative: DeepgramAlternative = {
    transcript: string(record.transcript, `${field}.transcript`),
  };
  if (record.confidence !== undefined)
    alternative.confidence = confidence(
      record.confidence,
      `${field}.confidence`,
    );
  if (record.words !== undefined)
    alternative.words = parseWords(record.words, `${field}.words`);
  if (record.languages !== undefined)
    alternative.languages = stringArray(record.languages, `${field}.languages`);
  if (record.languages_hinted !== undefined)
    alternative.languages_hinted = stringArray(
      record.languages_hinted,
      `${field}.languages_hinted`,
    );
  return alternative;
}

function parseResponse(value: unknown): {
  metadata: DeepgramMetadata;
  primary: DeepgramAlternative | null;
  utterances: DeepgramUtterance[];
} {
  const root = object(value, 'response');
  const metadata = parseMetadata(root.metadata);
  const results = object(root.results, 'results');
  if (!Array.isArray(results.channels)) invalid('results.channels');
  const channels = results.channels;
  if (channels.length !== metadata.channels) invalid('results.channels.length');
  const utterances = parseUtterances(results.utterances, 'results.utterances');

  if (channels.length === 0) invalid('results.channels');
  const primaryChannel = object(channels[0], 'results.channels.0');
  if (!Array.isArray(primaryChannel.alternatives))
    invalid('results.channels.0.alternatives');
  const alternatives = primaryChannel.alternatives;
  const primary =
    alternatives.length === 0
      ? null
      : parseAlternative(alternatives[0], 'results.channels.0.alternatives.0');
  if (primary === null && utterances.length > 0)
    invalid('results.channels.0.alternatives');

  return { metadata, primary, utterances };
}

function addIssue(
  issues: DeepgramInspectionIssue[],
  issue: DeepgramInspectionIssue,
): void {
  if (!issues.includes(issue)) issues.push(issue);
}

export function inspectDeepgramResponse(
  value: unknown,
  { expectUtterances = true }: { expectUtterances?: boolean } = {},
): DeepgramResponseInspection {
  const { metadata, primary, utterances } = parseResponse(value);
  const transcript = primary?.transcript ?? '';
  const confidence = primary?.confidence ?? null;
  const words = primary?.words ?? [];
  const hasTranscript = transcript.trim().length > 0;
  const hasWords = words.length > 0;
  const issues: DeepgramInspectionIssue[] = [];

  if (!hasTranscript && !hasWords) {
    if (utterances.length > 0) addIssue(issues, 'MISSING_WORDS');
    return {
      state: utterances.length > 0 ? 'partial' : 'empty',
      metadata,
      transcript,
      confidence,
      words,
      utterances,
      issues,
    };
  }

  if (!hasTranscript && hasWords) addIssue(issues, 'TRANSCRIPT_WORDS_MISMATCH');
  if (hasTranscript && !hasWords) addIssue(issues, 'MISSING_WORDS');
  if (hasTranscript && hasWords && expectUtterances && utterances.length === 0)
    addIssue(issues, 'MISSING_UTTERANCES');

  const state: DeepgramInspectionState =
    issues.length === 0 ? 'complete' : 'partial';
  return {
    state,
    metadata,
    transcript,
    confidence,
    words,
    utterances,
    issues,
  };
}
