import { config } from "./config.js";

export async function embedText(text: string): Promise<number[]> {
  if (!config.EMBEDDING_API_KEY || !config.EMBEDDING_API_URL) {
    throw new Error("Semantic search is unavailable: configure embedding API credentials");
  }

  const response = await fetch(config.EMBEDDING_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.EMBEDDING_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: config.EMBEDDING_MODEL,
      input: text,
      dimensions: config.EMBEDDING_DIMENSIONS
    })
  });
  if (!response.ok) {
    throw new Error(`Embedding provider returned HTTP ${response.status}`);
  }

  const result = (await response.json()) as {
    data?: Array<{ embedding?: number[] }>;
  };
  const vector = result.data?.[0]?.embedding;
  if (!vector || vector.length !== config.EMBEDDING_DIMENSIONS) {
    throw new Error("Embedding provider returned a vector with unexpected dimensions");
  }
  return vector;
}
