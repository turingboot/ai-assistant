export interface SemanticHit {
  chunkId: number;
  distance: number;
}

export interface FaqSemanticHit {
  faqId: number;
  distance: number;
}

/** @deprecated PostgreSQL callers use AsyncSemanticIndex. */
export interface SemanticIndex {
  upsert(chunkId: number, embedding: readonly number[]): void;
  removeByDocument(documentId: number): void;
  search(queryEmbedding: readonly number[], scopes: readonly string[], limit: number): SemanticHit[];
  upsertFaq(faqId: number, embedding: readonly number[]): void;
  removeFaq(faqId: number): void;
  searchFaq(queryEmbedding: readonly number[], limit: number): FaqSemanticHit[];
}
