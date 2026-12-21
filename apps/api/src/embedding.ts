/** Client for an OpenAI-compatible embeddings endpoint. Disabled unless configured. */
import { intEnv } from './queues.js';

export class EmbeddingError extends Error {
  constructor(readonly code: string, readonly retryable: boolean) {
    super(code);
    this.name = 'EmbeddingError';
  }
}

export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
}

/** Returns null when disabled. A partial configuration is a startup error. */
export function createEmbedder(fetchImpl: typeof fetch = fetch): Embedder | null {
  const names = ['EMBEDDING_API_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_MODEL', 'EMBEDDING_DIMENSIONS'];
  const present = names.filter((name) => process.env[name]?.trim());
  if (present.length === 0) return null;
  if (present.length !== names.length) {
    throw new Error(`Set all or none of: ${names.join(', ')}`);
  }

  const url = new URL(process.env.EMBEDDING_API_URL!.trim());
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('EMBEDDING_API_URL must use https');
  const apiKey = process.env.EMBEDDING_API_KEY!.trim();
  const model = process.env.EMBEDDING_MODEL!.trim();
  const dimensions = intEnv('EMBEDDING_DIMENSIONS', 0, 1, 4096);
  const maxChars = intEnv('EMBEDDING_MAX_CHARS', 8_000, 100, 100_000);
  const timeoutMs = intEnv('EMBEDDING_TIMEOUT_MS', 10_000, 100, 45_000);

  return {
    model,
    dimensions,
    async embed(text) {
      let response: Response;
      let body: unknown;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, input: text.slice(0, maxChars), dimensions }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          // Only input errors are permanent. Auth, quota, and outages can be fixed later.
          const permanent = [400, 413, 422].includes(response.status);
          throw new EmbeddingError(`embedding_http_${response.status}`, !permanent);
        }
        body = await response.json();
      } catch (error) {
        if (error instanceof EmbeddingError) throw error;
        // The provider's message is dropped because it may echo the input.
        throw new EmbeddingError('embedding_request_failed', true);
      }

      const vector = (body as { data?: Array<{ embedding?: unknown }> } | null)?.data?.[0]?.embedding;
      if (!Array.isArray(vector)) throw new EmbeddingError('embedding_malformed_response', true);
      if (vector.length !== dimensions) throw new EmbeddingError('embedding_dimension_mismatch', true);
      if (!vector.every((n) => typeof n === 'number' && Number.isFinite(n)) || vector.every((n) => n === 0)) {
        throw new EmbeddingError('embedding_invalid_values', true);
      }
      return vector as number[];
    },
  };
}
