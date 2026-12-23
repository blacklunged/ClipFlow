export type ManualResult = { kind: 'manualNote'; note: string };

export function parseManualResult(text: string): ManualResult {
  const value: unknown = JSON.parse(text);
  if (
    value === null ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    !('note' in value) ||
    value.kind !== 'manualNote' ||
    typeof value.note !== 'string' ||
    value.note.trim().length === 0
  ) {
    throw new Error('Нужен JSON с kind="manualNote" и непустым note.');
  }
  return { kind: 'manualNote', note: value.note.trim() };
}
