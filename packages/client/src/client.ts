import { createTransport } from "./transport.js";
import type {
  ClientOptions,
  Credentials,
  HealthResponse,
  ListRecordsOptions,
  ReadyResponse,
  RecordInput,
  RecordPage,
  RequestOptions,
  Session,
  StackwickRecord,
} from "./types.js";

export interface StackwickClient {
  health(options?: RequestOptions): Promise<HealthResponse>;
  ready(options?: RequestOptions): Promise<ReadyResponse>;

  signIn(
    collection: string,
    credentials: Credentials,
    options?: RequestOptions,
  ): Promise<Session>;
  me<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    options?: RequestOptions,
  ): Promise<RecordType>;
  signOut(collection: string, options?: RequestOptions): Promise<null>;

  createRecord<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    record: RecordInput,
    options?: RequestOptions,
  ): Promise<RecordType>;
  listRecords<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    options?: ListRecordsOptions,
  ): Promise<RecordPage<RecordType>>;
  getRecord<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    id: string,
    options?: RequestOptions,
  ): Promise<RecordType>;
  updateRecord<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    id: string,
    record: RecordInput,
    options?: RequestOptions,
  ): Promise<RecordType>;
  deleteRecord(
    collection: string,
    id: string,
    options?: RequestOptions,
  ): Promise<null>;

  getToken(): string | undefined;
  setToken(token: string | null | undefined): void;
}

function requirePathSegment(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new TypeError(`${label} must be a non-empty string.`);
  // Fetch normalizes dot segments after URL encoding, changing the route.
  if (value === "." || value === "..")
    throw new TypeError(`${label} cannot be a dot segment.`);
  return encodeURIComponent(value);
}

function normalizeToken(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string")
    throw new TypeError("token must be a string, or null to clear it.");
  if (value.length === 0)
    throw new TypeError("token must be a non-empty string.");
  return value;
}

function isSession(data: unknown): data is Session {
  return (
    typeof data === "object" &&
    data !== null &&
    "token" in data &&
    typeof data.token === "string" &&
    data.token.length > 0 &&
    "expiresAt" in data &&
    typeof data.expiresAt === "string"
  );
}

function createStackwickClient(options: ClientOptions): StackwickClient {
  if (typeof options !== "object" || options === null)
    throw new TypeError("options must be an object.");
  const { onTokenChange } = options;
  if (onTokenChange !== undefined && typeof onTokenChange !== "function")
    throw new TypeError("onTokenChange must be a function.");

  const transport = createTransport({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  });
  let token = normalizeToken(options.token);

  function updateToken(next: string | undefined) {
    if (next === token) return;
    token = next;
    onTokenChange?.(token);
  }

  function collectionPath(collection: string): string {
    return `/api/collections/${requirePathSegment(collection, "collection")}`;
  }

  function recordsPath(collection: string): string {
    return `${collectionPath(collection)}/records`;
  }

  function recordPath(collection: string, id: string): string {
    const idSegment = requirePathSegment(id, "id");
    return `${recordsPath(collection)}/${idSegment}`;
  }

  return {
    health(options = {}) {
      return transport.request<HealthResponse>({
        method: "GET",
        path: "/api/health",
        signal: options.signal,
      });
    },

    ready(options = {}) {
      return transport.request<ReadyResponse>({
        method: "GET",
        path: "/ready",
        signal: options.signal,
      });
    },

    async signIn(collection, credentials, options = {}) {
      const session = await transport.request<Session>({
        method: "POST",
        path: `${collectionPath(collection)}/auth-with-password`,
        body: credentials,
        signal: options.signal,
        validate: isSession,
      });
      updateToken(session.token);
      return session;
    },

    me(collection, options = {}) {
      return transport.request({
        method: "GET",
        path: `${collectionPath(collection)}/auth/me`,
        token,
        signal: options.signal,
      });
    },

    async signOut(collection, options = {}) {
      const revokedToken = token;
      const result = await transport.request<null>({
        method: "POST",
        path: `${collectionPath(collection)}/auth/logout`,
        token: revokedToken,
        signal: options.signal,
      });
      if (token === revokedToken) updateToken(undefined);
      return result;
    },

    createRecord(collection, record, options = {}) {
      return transport.request({
        method: "POST",
        path: recordsPath(collection),
        body: record,
        token,
        signal: options.signal,
      });
    },

    listRecords(collection, options = {}) {
      const params = new URLSearchParams();
      if (options.page !== undefined) params.set("page", String(options.page));
      if (options.perPage !== undefined)
        params.set("perPage", String(options.perPage));
      const query = params.toString();
      return transport.request({
        method: "GET",
        path: `${recordsPath(collection)}${query ? `?${query}` : ""}`,
        token,
        signal: options.signal,
      });
    },

    getRecord(collection, id, options = {}) {
      return transport.request({
        method: "GET",
        path: recordPath(collection, id),
        token,
        signal: options.signal,
      });
    },

    updateRecord(collection, id, record, options = {}) {
      return transport.request({
        method: "PATCH",
        path: recordPath(collection, id),
        body: record,
        token,
        signal: options.signal,
      });
    },

    deleteRecord(collection, id, options = {}) {
      return transport.request({
        method: "DELETE",
        path: recordPath(collection, id),
        token,
        signal: options.signal,
      });
    },

    getToken() {
      return token;
    },

    setToken(nextToken) {
      updateToken(normalizeToken(nextToken));
    },
  };
}

export { createStackwickClient };
