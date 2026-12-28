import type { SpeechRange } from '../../modules/clips/captions/speech-ranges.js';

export function dialogueAudioFilter(
  ranges: readonly SpeechRange[],
  timelineOriginMs: number,
): string {
  if (!ranges.length) return 'volume=0';

  const fadeMs = 35;
  const levels = ranges.map(({ startMs, endMs }) => {
    const start = (startMs - timelineOriginMs) / 1000;
    const end = (endMs - timelineOriginMs) / 1000;
    const fade = Math.min(fadeMs, (endMs - startMs) / 2) / 1000;
    const fadeIn = start <= 0 ? '1' : `(t-${start})/${fade}`;
    return `clip(min(${fadeIn},(${end}-t)/${fade}),0,1)`;
  });
  return [
    'aformat=channel_layouts=stereo',
    'dialoguenhance=original=0:enhance=1.5:voice=4',
    'pan=stereo|FL=FC|FR=FC',
    'aresample=48000',
    'asetnsamples=n=480:p=0',
    `volume='${levels.join('+')}':eval=frame`,
  ].join(',');
}
