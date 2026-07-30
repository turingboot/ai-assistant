export interface EmbeddingProvider {
  embed(inputs: readonly string[]): Promise<number[][]>;
}

export interface OpenAiCompatibleEmbeddingOptions {
  apiUrl: string;
  apiKey: string | undefined;
  model: string;
  dimension: number;
  timeoutMs?: number;
}

interface EmbeddingResponse {
  data?: Array<{ index?: unknown; embedding?: unknown }>;
}

/** Calls a configured OpenAI-compatible /v1/embeddings endpoint. */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly options: OpenAiCompatibleEmbeddingOptions) {}

  async embed(inputs: readonly string[]): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const response = await fetch(this.options.apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.options.model,
        input: inputs,
        // Keep the provider response dimension aligned with the pgvector column.
        dimensions: this.options.dimension,
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
    });
    if (!response.ok) throw new Error(`Embedding API request failed: ${response.status}`);
    const payload = await response.json() as EmbeddingResponse;
    const entries = payload.data;
    if (!entries || entries.length !== inputs.length || entries.some((item) => !Array.isArray(item.embedding))) {
      throw new Error("Embedding API returned an invalid response");
    }
    const ordered = [...entries].sort((left, right) => Number(left.index ?? 0) - Number(right.index ?? 0));
    return ordered.map((entry) => (entry.embedding as unknown[]).map((value: unknown) => Number(value)));
  }
}
