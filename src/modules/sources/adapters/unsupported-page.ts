import type {
  SourceAdapter,
  SourceAdapterInput,
  SourceAdapterResolution,
} from '../remote-source.js';

export class UnsupportedPageAdapter implements SourceAdapter {
  readonly provider = 'unsupported-page';
  readonly adapterVersion = '1';

  supports(input: SourceAdapterInput): boolean {
    return (
      input.requestedKind === 'videoPage' || input.requestedKind === 'taskPage'
    );
  }

  resolve(input: SourceAdapterInput): SourceAdapterResolution {
    return {
      inputKind: input.requestedKind === 'taskPage' ? 'taskPage' : 'videoPage',
      provider: null,
      adapterVersion: null,
      outcome: 'manual',
    };
  }
}

export class UnknownServiceAdapter implements SourceAdapter {
  readonly provider = 'unknown-service';
  readonly adapterVersion = '1';

  supports(input: SourceAdapterInput): boolean {
    return input.requestedKind === 'auto';
  }

  resolve(): SourceAdapterResolution {
    return {
      inputKind: 'unknown',
      provider: null,
      adapterVersion: null,
      outcome: 'manual',
    };
  }
}
