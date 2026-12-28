import type { HighlightSentence } from './repository.js';

export interface ComparableCandidate {
  candidateId: string;
  punchlineStartMs: number;
  lastSentenceEndMs: number;
  sentences: readonly HighlightSentence[];
}

export interface CandidateMatch {
  kind: 'duplicate' | 'boundary';
  matchedCandidateId: string;
  textSimilarity: number;
  punchlineOverlap: number;
}

function normalizedTokens(sentences: readonly HighlightSentence[]): string[] {
  return sentences
    .flatMap((sentence) =>
      sentence.text
        .toLowerCase()
        .replaceAll('ё', 'е')
        .split(/\P{L}+/u),
    )
    .filter(Boolean);
}

function levenshtein(
  left: readonly string[],
  right: readonly string[],
): number {
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const [leftIndex, leftToken] of left.entries()) {
    const current = [leftIndex + 1];
    for (const [rightIndex, rightToken] of right.entries()) {
      current.push(
        Math.min(
          (current[rightIndex] ?? 0) + 1,
          (previous[rightIndex + 1] ?? 0) + 1,
          (previous[rightIndex] ?? 0) + (leftToken === rightToken ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

export function normalizedText(left: readonly HighlightSentence[]): string {
  return normalizedTokens(left).join(' ');
}

export function textSimilarity(
  left: readonly HighlightSentence[],
  right: readonly HighlightSentence[],
): number {
  const leftTokens = normalizedTokens(left);
  const rightTokens = normalizedTokens(right);
  const longest = Math.max(leftTokens.length, rightTokens.length);
  if (longest === 0) return 0;
  return 1 - levenshtein(leftTokens, rightTokens) / longest;
}

export function punchlineOverlap(
  left: Pick<ComparableCandidate, 'punchlineStartMs' | 'lastSentenceEndMs'>,
  right: Pick<ComparableCandidate, 'punchlineStartMs' | 'lastSentenceEndMs'>,
): number {
  const intersection = Math.max(
    0,
    Math.min(left.lastSentenceEndMs, right.lastSentenceEndMs) -
      Math.max(left.punchlineStartMs, right.punchlineStartMs),
  );
  const union =
    Math.max(left.lastSentenceEndMs, right.lastSentenceEndMs) -
    Math.min(left.punchlineStartMs, right.punchlineStartMs);
  return union > 0 ? intersection / union : 0;
}

export function compareCandidates(
  left: ComparableCandidate,
  right: ComparableCandidate,
): CandidateMatch | null {
  const similarity = textSimilarity(left.sentences, right.sentences);
  const overlap = punchlineOverlap(left, right);
  const startDistance = Math.abs(
    left.punchlineStartMs - right.punchlineStartMs,
  );
  const sameText =
    normalizedText(left.sentences) === normalizedText(right.sentences);
  if (
    (sameText && (overlap >= 0.6 || startDistance <= 2_000)) ||
    (similarity >= 0.92 && overlap >= 0.75)
  )
    return {
      kind: 'duplicate',
      matchedCandidateId: right.candidateId,
      textSimilarity: similarity,
      punchlineOverlap: overlap,
    };
  if (similarity >= 0.72 && (overlap >= 0.25 || startDistance <= 5_000))
    return {
      kind: 'boundary',
      matchedCandidateId: right.candidateId,
      textSimilarity: similarity,
      punchlineOverlap: overlap,
    };
  return null;
}

export function findCandidateMatch(
  candidate: ComparableCandidate,
  existing: readonly ComparableCandidate[],
): CandidateMatch | null {
  let best: CandidateMatch | null = null;
  for (const item of existing) {
    const match = compareCandidates(candidate, item);
    if (!match) continue;
    if (match.kind === 'duplicate' && best?.kind !== 'duplicate') {
      best = match;
      continue;
    }
    if (
      !best ||
      (match.kind === best.kind &&
        match.textSimilarity + match.punchlineOverlap >
          best.textSimilarity + best.punchlineOverlap)
    )
      best = match;
  }
  return best;
}
