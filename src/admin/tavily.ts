import { tavily } from "@tavily/core";

export interface TavilySource { title: string; url: string; content: string; }

export interface ProductSearchClient {
  search(productName: string, extra?: string): Promise<TavilySource[]>;
}

export function createTavilySearchClient(apiKey: string): ProductSearchClient {
  const client = tavily({ apiKey });
  return {
    async search(productName: string, extra = ""): Promise<TavilySource[]> {
      const response = await client.search([productName, extra].filter(Boolean).join(" "), {
        searchDepth: "advanced", maxResults: 5, includeRawContent: "text", timeout: 15_000,
      });
      const sources = response.results.map((result) => ({ title: result.title, url: result.url, content: result.rawContent || result.content }));
      if (sources.some((source) => source.content.trim().length >= 300)) return sources;
      const urls = sources.map((source) => source.url).filter(Boolean).slice(0, 3);
      if (!urls.length) return sources;
      const extracted = await client.extract(urls, { format: "text", timeout: 15_000 });
      return extracted.results.map((result) => ({ title: result.title ?? result.url, url: result.url, content: result.rawContent }));
    },
  };
}
