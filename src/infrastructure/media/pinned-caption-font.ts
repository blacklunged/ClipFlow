import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  CaptionFontError,
  captionFontDescriptor,
} from '../../modules/clips/captions/caption-fonts.js';

export class PinnedCaptionFontVerifier {
  async verify(fontId: string): Promise<void> {
    const font = captionFontDescriptor(fontId);
    let bytes: Buffer;
    try {
      bytes = await readFile(font.filePath);
    } catch {
      throw new CaptionFontError('CAPTION_FONT_UNAVAILABLE', fontId);
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== font.sha256)
      throw new CaptionFontError('CAPTION_FONT_CHECKSUM_MISMATCH', fontId);
  }
}
