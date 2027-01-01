export const EPISODE_SELECTION_MODELS = {
  kimi: 'Kimi K3.1 Pro',
  deepseek: 'DeepSeek V4.1 Flash',
} as const;

export type EpisodeSelectionModel = keyof typeof EPISODE_SELECTION_MODELS;
export const MAX_EPISODE_SELECTION_CRITERIA_LENGTH = 2000;

export interface EpisodeSelectionOptions {
  model?: EpisodeSelectionModel;
  criteria?: string;
}

export function isEpisodeSelectionModel(
  value: unknown,
): value is EpisodeSelectionModel {
  return (
    typeof value === 'string' && Object.hasOwn(EPISODE_SELECTION_MODELS, value)
  );
}
