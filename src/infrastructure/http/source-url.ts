import { createHash } from 'node:crypto';
import type {
  NormalizedSourceUrl,
  SourceUrlNormalizer,
} from '../../modules/sources/remote-source.js';
import { RemoteSourceError } from '../../modules/sources/remote-source.js';

const maximumUrlLength = 4096;

function hasUnsafeCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export class HttpsSourceUrlNormalizer implements SourceUrlNormalizer {
  normalize(value: string): NormalizedSourceUrl {
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > maximumUrlLength ||
      hasUnsafeCharacter(value)
    )
      throw new RemoteSourceError('SOURCE_INVALID_URL');

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new RemoteSourceError('SOURCE_INVALID_URL');
    }
    if (parsed.protocol !== 'https:')
      throw new RemoteSourceError('SOURCE_INVALID_URL');
    if (parsed.username || parsed.password)
      throw new RemoteSourceError('SOURCE_INVALID_URL');
    if (parsed.port && parsed.port !== '443')
      throw new RemoteSourceError('SOURCE_INVALID_URL');
    if (!parsed.hostname || parsed.hostname.includes('%'))
      throw new RemoteSourceError('SOURCE_INVALID_URL');

    parsed.hash = '';
    const url = parsed.href;
    return {
      url,
      host: parsed.hostname,
      port: 443,
      fingerprint: createHash('sha256').update(url).digest('hex'),
    };
  }
}
