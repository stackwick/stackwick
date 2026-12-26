import type {
  CollectionApply,
  CollectionCatalog,
  CollectionDetails,
  CreateCollectionInput,
  SchemaSnapshot,
  SchemaSnapshotImport,
  SchemaSnapshotImportResult,
  UpdateCollectionInput,
} from "./collection-types.js";
import { createTransport, type TransportRequest } from "./transport.js";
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

  authWithPassword(
    collection: string,
    credentials: Credentials,
    options?: RequestOptions,
  ): Promise<Session>;
  me<RecordType extends { id: string } = StackwickRecord>(
    collection: string,
    options?: RequestOptions,
  ): Promise<RecordType>;
  signOut(collection: string, options?: RequestOptions): Promise<null>;

  listCollections(options?: RequestOptions): Promise<CollectionCatalog>;
  getCollection(
    collection: string,
    options?: RequestOptions,
  ): Promise<CollectionDetails>;
  createCollection(
    input: CreateCollectionInput,
    options?: RequestOptions,
  ): Promise<CollectionApply>;
  updateCollection(
    collection: string,
    input: UpdateCollectionInput,
    options?: RequestOptions,
  ): Promise<CollectionApply>;
  exportSchemaSnapshot(options?: RequestOptions): Promise<SchemaSnapshot>;
  importSchemaSnapshot(
    input: SchemaSnapshotImport,
    options?: RequestOptions,
  ): Promise<SchemaSnapshotImportResult>;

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
  setToken(token: string | null | undefined): void | Promise<void>;
}

const collectionsPath = "/api/collections";
const snapshotPath = `${collectionsPath}?format=snapshot`;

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
  const { onTokenChange, tokenStorage } = options;
  if (onTokenChange !== undefined && typeof onTokenChange !== "function")
    throw new TypeError("onTokenChange must be a function.");
  if (
    tokenStorage !== undefined &&
    (typeof tokenStorage?.getToken !== "function" ||
      typeof tokenStorage?.setToken !== "function")
  )
    throw new TypeError("tokenStorage must provide getToken and setToken.");

  const transport = createTransport({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  });
  let token = normalizeToken(options.token);
  let tokenLoaded = !tokenStorage || options.token !== undefined;
  let pendingRead: Promise<void> | undefined;
  let pendingWrite = Promise.resolve();

  function cacheToken(next: string | undefined) {
    if (next === token) return;
    token = next;
    onTokenChange?.(token);
  }

  function updateToken(next: string | undefined): void | Promise<void> {
    tokenLoaded = true;
    let write: Promise<void> | undefined;
    if (tokenStorage) {
      // Keep a slow save from finishing after a later clear or replacement.
      write = pendingWrite.then(() => tokenStorage.setToken(next ?? null));
      pendingWrite = write.catch(() => {});
    }
    cacheToken(next);
    return write;
  }

  function withToken<Data>(
    send: (currentToken: string | undefined) => Promise<Data>,
  ): Promise<Data> {
    if (tokenLoaded || !tokenStorage) return send(token);
    pendingRead ??= Promise.resolve()
      .then(() => tokenStorage.getToken())
      .then((stored) => {
        if (tokenLoaded) return;
        const restored = normalizeToken(stored);
        tokenLoaded = true;
        cacheToken(restored);
      })
      .finally(() => {
        pendingRead = undefined;
      });
    return pendingRead.then(() => send(token));
  }

  function authorizedRequest<Data>(
    request: Omit<TransportRequest, "token">,
  ): Promise<Data> {
    return withToken((token) => transport.request<Data>({ ...request, token }));
  }

  function collectionPath(collection: string): string {
    return `${collectionsPath}/${requirePathSegment(collection, "collection")}`;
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

    async authWithPassword(collection, credentials, options = {}) {
      const session = await transport.request<Session>({
        method: "POST",
        path: `${collectionPath(collection)}/auth-with-password`,
        body: credentials,
        signal: options.signal,
        validate: isSession,
      });
      await updateToken(session.token);
      return session;
    },

    me(collection, options = {}) {
      return authorizedRequest({
        method: "GET",
        path: `${collectionPath(collection)}/auth/me`,
        signal: options.signal,
      });
    },

    async signOut(collection, options = {}) {
      const path = `${collectionPath(collection)}/auth/logout`;
      return withToken(async (revokedToken) => {
        const result = await transport.request<null>({
          method: "POST",
          path,
          token: revokedToken,
          signal: options.signal,
        });
        if (token === revokedToken) await updateToken(undefined);
        return result;
      });
    },

    listCollections(options = {}) {
      return authorizedRequest({
        method: "GET",
        path: collectionsPath,
        signal: options.signal,
      });
    },

    getCollection(collection, options = {}) {
      return authorizedRequest({
        method: "GET",
        path: collectionPath(collection),
        signal: options.signal,
      });
    },

    createCollection(input, options = {}) {
      return authorizedRequest({
        method: "POST",
        path: collectionsPath,
        body: input,
        signal: options.signal,
      });
    },

    updateCollection(collection, input, options = {}) {
      return authorizedRequest({
        method: "PATCH",
        path: collectionPath(collection),
        body: input,
        signal: options.signal,
      });
    },

    exportSchemaSnapshot(options = {}) {
      return authorizedRequest({
        method: "GET",
        path: snapshotPath,
        signal: options.signal,
      });
    },

    importSchemaSnapshot(input, options = {}) {
      return authorizedRequest({
        method: "POST",
        path: snapshotPath,
        body: input,
        signal: options.signal,
      });
    },

    createRecord(collection, record, options = {}) {
      return authorizedRequest({
        method: "POST",
        path: recordsPath(collection),
        body: record,
        signal: options.signal,
      });
    },

    listRecords(collection, options = {}) {
      const params = new URLSearchParams();
      if (options.page !== undefined) params.set("page", String(options.page));
      if (options.perPage !== undefined)
        params.set("perPage", String(options.perPage));
      if (options.filter) {
        const { field, value } = options.filter;
        if (typeof value === "number" && !Number.isFinite(value))
          throw new TypeError("The filter value must be a finite number.");
        params.set("filterField", field);
        params.set("filterValue", JSON.stringify(value));
      }
      if (options.sort) {
        params.set("sort", options.sort.field);
        if (options.sort.direction)
          params.set("direction", options.sort.direction);
      }
      const query = params.toString();
      return authorizedRequest({
        method: "GET",
        path: `${recordsPath(collection)}${query ? `?${query}` : ""}`,
        signal: options.signal,
      });
    },

    getRecord(collection, id, options = {}) {
      return authorizedRequest({
        method: "GET",
        path: recordPath(collection, id),
        signal: options.signal,
      });
    },

    updateRecord(collection, id, record, options = {}) {
      return authorizedRequest({
        method: "PATCH",
        path: recordPath(collection, id),
        body: record,
        signal: options.signal,
      });
    },

    deleteRecord(collection, id, options = {}) {
      return authorizedRequest({
        method: "DELETE",
        path: recordPath(collection, id),
        signal: options.signal,
      });
    },

    getToken() {
      return token;
    },

    setToken(nextToken) {
      return updateToken(normalizeToken(nextToken));
    },
  };
}

export { createStackwickClient };
