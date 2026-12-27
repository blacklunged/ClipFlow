import type {
  SourceAdapter,
  SourceAdapterInput,
  SourceAdapterResolution,
} from '../remote-source.js';

const provider = 'https-direct';
const adapterVersion = '1';

function filenameFromUrl(value: string): string | undefined {
  const segment = new URL(value).pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export class GenericHttpsDirectAdapter implements SourceAdapter {
  readonly provider = provider;
  readonly adapterVersion = adapterVersion;

  supports(input: SourceAdapterInput): boolean {
    return input.requestedKind === 'directFile';
  }

  resolve(input: SourceAdapterInput): SourceAdapterResolution {
    const filename = filenameFromUrl(input.url.url);
    return {
      inputKind: 'directFile',
      provider: this.provider,
      adapterVersion: this.adapterVersion,
      outcome: 'fetch',
      fetchUrl: input.url.url,
      ...(filename ? { filename } : {}),
    };
  }
}
