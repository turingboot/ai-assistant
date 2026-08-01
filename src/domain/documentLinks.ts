
export interface ExtractedDocumentLink {
  pageNumber: number;
  label?: string;
  url: string;
  productCode?: string | null;
  productName?: string | null;
  specification?: string | null;
}

export interface DocumentLink extends ExtractedDocumentLink {
  id: number;
  documentId: number;
  productCode: string | null;
  productName: string | null;
  specification: string | null;
  status: "confirmed" | "needs_review" | "disabled";
}


