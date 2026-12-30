export interface WebSearchParams {
  query: string;
  focus?: string;
}

export interface WebFetchParams {
  url: string;
  focus?: string;
  maxChars?: number;
}

export interface WebProvider {
  search(params: WebSearchParams): Promise<string>;
  fetch(params: WebFetchParams): Promise<string>;
}
