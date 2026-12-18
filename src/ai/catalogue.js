/* The assistant's provider catalogue: the models a user may choose from.
 *
 * Curated, not exhaustive: these are the ids the app knows it can talk to and
 * price. Prices are the providers' published rates (US dollars per million
 * tokens) used for the spend estimate — a guide, not a bill. Update this one
 * table when providers change their sheets or ids.
 */

export const PROVIDERS = {
  openai: {
    label: 'OpenAI',
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini — fast and cheap', inputUsdPerM: '0.15', outputUsdPerM: '0.60' },
      { id: 'gpt-4o', label: 'GPT-4o — the strongest planner', inputUsdPerM: '2.50', outputUsdPerM: '10.00' },
    ],
  },
  anthropic: {
    label: 'Anthropic',
    models: [
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 — fast and cheap', inputUsdPerM: '1.00', outputUsdPerM: '5.00' },
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5 — the strongest planner', inputUsdPerM: '3.00', outputUsdPerM: '15.00' },
    ],
  },
  gemini: {
    label: 'Google Gemini',
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash — fast and cheap', inputUsdPerM: '0.30', outputUsdPerM: '2.50' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro — the strongest planner', inputUsdPerM: '1.25', outputUsdPerM: '10.00' },
    ],
  },
};

export function providerLabel(provider) {
  return PROVIDERS[provider]?.label ?? provider;
}

export function findModel(provider, model) {
  return PROVIDERS[provider]?.models.find((m) => m.id === model) ?? null;
}

/** Is this provider/model pair one the app offers? */
export function catalogueEntry(provider, model) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, provider)) return null;
  return findModel(provider, model);
}

/** Estimated cost in US dollars as an exact decimal string.
 * Prices are dollars per million tokens, so tokens × price is exact in
 * micro-dollars — integers all the way, no float ever touches money. */
function microDollars(tokens, pricePerM) {
  /* pricePerM is like "0.15" → micro-dollars per token = price × 1 (scaled):
   * 1M tokens × $0.15 = $150000 → per token = 0.15 micro-dollars. Multiply
   * the decimal string out by hand. */
  const [whole, frac = ''] = pricePerM.split('.');
  const scaled = Number.parseInt(whole + frac, 10);
  /* tokens × price / 10^(6 + frac.length) × 10^6 = tokens × price / 10^frac.length */
  const denom = 10 ** frac.length;
  const micro = (tokens * scaled) / denom;
  return Math.round(micro);
}

export function estimateCostUsd(promptTokens, completionTokens, model) {
  const inMicro = microDollars(promptTokens, model.inputUsdPerM);
  const outMicro = microDollars(completionTokens, model.outputUsdPerM);
  const totalMicro = inMicro + outMicro;
  const dollars = Math.floor(totalMicro / 1_000_000);
  const micro = totalMicro % 1_000_000;
  return `${dollars}.${String(micro).padStart(6, '0')}`;
}
