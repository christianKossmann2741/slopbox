/**
 * The models offered on the settings page, with what the request code needs to
 * know about each. Prices are US dollars per million tokens and are only used
 * to show the player a rough cost; the bill is whatever the API charges.
 */
export interface ModelInfo {
  id: string;
  name: string;
  blurb: string;
  inputPrice: number;
  outputPrice: number;
  /** Prices in fast mode, or null when the model has no fast mode. */
  fast: { inputPrice: number; outputPrice: number } | null;
  /** Whether a declined request can be retried server-side on another model. */
  fallbacks: boolean;
}

export const MODELS: ModelInfo[] = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    blurb: 'The default. Strong at ambitious builds and tricky mechanics.',
    inputPrice: 4,
    outputPrice: 20,
    fast: { inputPrice: 8, outputPrice: 40 },
    fallbacks: true,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    blurb: 'Half the price of Opus. Good for everyday building.',
    inputPrice: 2,
    outputPrice: 10,
    fast: null,
    fallbacks: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    blurb: 'The small, quick model, at a fraction of the price. Simpler results.',
    inputPrice: 0.1,
    outputPrice: 0.5,
    fast: null,
    fallbacks: false,
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    blurb: 'The most capable model. Takes its time and costs the most.',
    inputPrice: 8,
    outputPrice: 40,
    fast: { inputPrice: 16, outputPrice: 80 },
    fallbacks: true,
  },
];

export function modelInfo(id: string): ModelInfo | null {
  return MODELS.find((m) => m.id === id) ?? null;
}
