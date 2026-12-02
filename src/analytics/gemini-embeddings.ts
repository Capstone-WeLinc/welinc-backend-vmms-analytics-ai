import { createHash } from 'node:crypto';

export const EMBEDDING_DIMENSIONS = 1536;
export type EmbeddingTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export function embeddingModel(): string {
  return (process.env['EMBEDDING_MODEL']?.trim() || 'gemini-embedding-001').replace(/^models\//, '');
}

export function embeddingContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function vectorLiteral(embedding: readonly number[], hasVectorExtension = true): string {
  return hasVectorExtension ? `[${embedding.join(',')}]` : JSON.stringify(embedding);
}

interface GeminiEmbeddingsResponse {
  embeddings?: Array<{ values?: number[] }>;
  error?: { code?: number; message?: string; status?: string };
}

export async function generateEmbeddings(
  inputs: readonly string[],
  taskType: EmbeddingTask = 'RETRIEVAL_DOCUMENT',
): Promise<number[][]> {
  if (inputs.length === 0) return [];
  const apiKey = process.env['GEMINI_API_KEY']?.trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is required to generate embeddings.');
  const apiBaseUrl = (process.env['GEMINI_API_URL']?.trim() || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = embeddingModel();
  const endpoint = `${apiBaseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: inputs.map((input) => ({
        model: `models/${model}`,
        content: { parts: [{ text: input }] },
        taskType,
        outputDimensionality: EMBEDDING_DIMENSIONS,
      })),
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const responseBody = await response.text();
  let payload: GeminiEmbeddingsResponse;
  try {
    payload = JSON.parse(responseBody) as GeminiEmbeddingsResponse;
  } catch {
    throw new Error(`Gemini Embeddings API returned a non-JSON response (${response.status}).`);
  }
  if (!response.ok) throw new Error(`Gemini Embeddings API returned ${response.status}: ${payload.error?.message ?? response.statusText}`);
  const vectors = (payload.embeddings ?? []).map((embedding) => embedding.values ?? []);
  if (vectors.length !== inputs.length) throw new Error(`Gemini Embeddings API returned ${vectors.length} vectors for ${inputs.length} inputs.`);
  return vectors.map((vector, index) => {
    if (vector.length !== EMBEDDING_DIMENSIONS || vector.some((value) => !Number.isFinite(value))) {
      throw new Error(`Embedding ${index} is not a valid ${EMBEDDING_DIMENSIONS}-dimension vector.`);
    }
    const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(magnitude) || magnitude === 0) throw new Error(`Embedding ${index} has an invalid zero magnitude.`);
    return vector.map((value) => value / magnitude);
  });
}
