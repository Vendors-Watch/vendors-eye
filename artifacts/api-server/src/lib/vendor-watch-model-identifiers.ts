const amazonErgoModelIdPattern =
  /(?<![A-Za-z0-9_])(?:(?:global|us)\.)?amazon\.ergo-1\.0(?=$|[^A-Za-z0-9_/:.-]|[.](?=\s|$))/gi;

export const AMAZON_ERGO_MODEL_ID = "amazon.ergo-1.0";

export function normalizeProviderModelId(modelId: string): string {
  return /^(?:(?:global|us)\.)?amazon\.ergo-1\.0$/i.test(modelId)
    ? AMAZON_ERGO_MODEL_ID
    : modelId;
}

export function providerModelIdsIn(text: string): Set<string> {
  const normalizedText = text.replace(/[\u2010-\u2015\u2212]/g, "-");
  const modelIds = new Set(
    [...normalizedText.matchAll(amazonErgoModelIdPattern)].map(() => AMAZON_ERGO_MODEL_ID),
  );
  if (/\bamazon\s+ergo[-\s]+1\.0\b/i.test(normalizedText)) {
    modelIds.add(AMAZON_ERGO_MODEL_ID);
  }
  return modelIds;
}

export function containsAmazonErgoModelId(text: string, modelId: string): boolean {
  if (normalizeProviderModelId(modelId) !== AMAZON_ERGO_MODEL_ID) return false;
  return providerModelIdsIn(text).has(AMAZON_ERGO_MODEL_ID);
}
