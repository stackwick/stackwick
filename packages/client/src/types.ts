export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type RecordValue = string | number | boolean | null;

export type StackwickRecord = { id: string } & {
  [field: string]: RecordValue;
};

export type RecordInput = Record<string, RecordValue>;

export interface RecordPage<
  RecordType extends { id: string } = StackwickRecord,
> {
  page: number;
  perPage: number;
  totalPages: number;
  totalItems: number;
  items: RecordType[];
}

export interface HealthResponse {
  status: "ok";
}

export interface ReadyResponse {
  ready: true;
}

export interface Credentials {
  email: string;
  password: string;
}

export interface Session {
  token: string;
  expiresAt: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface ListRecordsOptions extends RequestOptions {
  page?: number;
  perPage?: number;
}

export interface ClientOptions {
  baseUrl: string;
  token?: string | null;
  fetch?: FetchLike;
  onTokenChange?: (token: string | undefined) => void;
}
