import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  adminCollection,
  type Collection,
  type CollectionCatalog,
  StackwickApiError,
  type StackwickClient,
} from "./api";
import { CollectionSettings } from "./collection-settings";
import { Records } from "./records";
import { SchemaSnapshots } from "./schema-snapshots";

export function SessionWorkspace({
  api,
  expiresAt,
  onExit,
}: {
  api: StackwickClient;
  expiresAt: string;
  onExit: (api: StackwickClient) => void;
}) {
  const exit = useCallback(() => {
    api.setToken(null);
    onExit(api);
  }, [api, onExit]);
  const [client] = useState(
    () =>
      new QueryClient({
        queryCache: new QueryCache({
          onError(error) {
            if (error instanceof StackwickApiError && error.status === 401)
              exit();
          },
        }),
        mutationCache: new MutationCache({
          onError(error) {
            if (error instanceof StackwickApiError && error.status === 401)
              exit();
          },
        }),
        defaultOptions: { queries: { retry: false, staleTime: 20_000 } },
      }),
  );

  useEffect(() => {
    const deadline = Date.parse(expiresAt);
    const timer = window.setTimeout(
      exit,
      Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0,
    );
    return () => window.clearTimeout(timer);
  }, [exit, expiresAt]);
  useEffect(() => () => client.clear(), [client]);

  return (
    <QueryClientProvider client={client}>
      <Workspace api={api} onExit={exit} />
    </QueryClientProvider>
  );
}

function Workspace({
  api,
  onExit,
}: {
  api: StackwickClient;
  onExit: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [showCollections, setShowCollections] = useState(false);
  const collectionToggle = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [settings, setSettings] = useState<{
    collection: Collection | null;
    revision: string;
  } | null>(null);
  const [snapshotRevision, setSnapshotRevision] = useState<string | null>(null);
  const client = useQueryClient();
  const catalog = useQuery({
    queryKey: ["collections"],
    queryFn: ({ signal }) => api.listCollections({ signal }),
  });
  const collections = catalog.data?.collections ?? [];
  const firstApplication = collections.find(({ isSystem }) => !isSystem);
  const current =
    collections.find(({ name }) => name === selected) ?? firstApplication;
  const currentName = current?.name;
  useEffect(() => {
    if (!selected && currentName) setSelected(currentName);
  }, [currentName, selected]);
  const matching = collections.filter(({ name }) =>
    name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const application = matching.filter(({ isSystem }) => !isSystem);
  const system = matching.filter(({ isSystem }) => isSystem);

  function openNewCollection() {
    if (catalog.data)
      setSettings({ collection: null, revision: catalog.data.revision });
  }

  function openSnapshots() {
    if (catalog.data) setSnapshotRevision(catalog.data.revision);
  }

  async function signOut() {
    setSigningOut(true);
    setLogoutError("");
    try {
      await api.signOut(adminCollection);
      onExit();
    } catch (error) {
      if (error instanceof StackwickApiError && error.status === 401) onExit();
      else setLogoutError("Could not sign out. Try again.");
    } finally {
      setSigningOut(false);
    }
  }

  function refreshSchema() {
    void client.invalidateQueries({ queryKey: ["collections"] });
    void client.invalidateQueries({ queryKey: ["records"] });
  }

  function collectionItem(collection: Collection) {
    return (
      <li key={collection.name}>
        <button
          type="button"
          className="collection-link"
          aria-current={current?.name === collection.name ? "true" : undefined}
          onClick={() => {
            setSelected(collection.name);
            setShowCollections(false);
            collectionToggle.current?.focus();
          }}
        >
          {collection.name}
        </button>
      </li>
    );
  }

  return (
    <div className="dashboard-shell">
      <header className="topbar">
        <strong>Stackwick</strong>
        <span className="section-name">Collections</span>
        <button
          type="button"
          ref={collectionToggle}
          className="collection-toggle"
          aria-expanded={showCollections}
          aria-controls="collection-sidebar"
          onClick={() => setShowCollections((shown) => !shown)}
        >
          Collections
        </button>
        <button
          className="sign-out"
          type="button"
          disabled={signingOut}
          onClick={signOut}
        >
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </header>
      {logoutError && (
        <p role="alert" className="banner">
          {logoutError}
        </p>
      )}
      <div className="workspace">
        <aside
          id="collection-sidebar"
          className={`sidebar${showCollections ? " sidebar-open" : ""}`}
          aria-label="Collections"
        >
          <div className="sidebar-heading">
            <h2>Collections</h2>
            <button
              type="button"
              aria-label="Refresh collections"
              disabled={catalog.isFetching}
              onClick={() => catalog.refetch()}
            >
              ↻
            </button>
          </div>
          <div className="collection-search">
            <input
              ref={searchInput}
              aria-label="Search collections"
              placeholder="Search collections…"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setSearch("");
                  searchInput.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
          <nav aria-label="Collection list">
            <ul>{application.map(collectionItem)}</ul>
            {system.length > 0 && (
              <details
                open={
                  Boolean(search.trim()) ||
                  current?.isSystem ||
                  !firstApplication
                }
              >
                <summary>System</summary>
                <ul>{system.map(collectionItem)}</ul>
              </details>
            )}
            {catalog.data && matching.length === 0 && (
              <p role="status">No matching collections.</p>
            )}
          </nav>
          {catalog.data && (
            <div className="sidebar-actions">
              <button
                type="button"
                className="new-collection"
                onClick={openNewCollection}
              >
                New collection
              </button>
              <button
                type="button"
                className="new-collection"
                onClick={openSnapshots}
              >
                Schema snapshots
              </button>
            </div>
          )}
        </aside>
        <main className="collection-main">
          {catalog.isPending && (
            <p role="status" className="notice">
              Loading collections…
            </p>
          )}
          {catalog.isError && (
            <div className="notice">
              <p role="alert">{catalog.error.message}</p>
              <button type="button" onClick={() => catalog.refetch()}>
                Retry
              </button>
            </div>
          )}
          {catalog.data && !current && (
            <section className="workspace-empty workspace-welcome">
              <p className="workspace-eyebrow">Get started</p>
              <h1>Create your first collection</h1>
              <p>
                Collections define the data your app stores. Create a base
                collection for records or an auth collection for user accounts.
              </p>
              <div className="toolbar-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={openNewCollection}
                >
                  Create first collection
                </button>
                <button type="button" onClick={openSnapshots}>
                  Import a snapshot
                </button>
              </div>
            </section>
          )}
          {current && (
            <Records
              key={current.name}
              collection={current}
              api={api}
              onSettings={() => {
                if (catalog.data)
                  setSettings({
                    collection: current,
                    revision: catalog.data.revision,
                  });
              }}
            />
          )}
        </main>
      </div>
      {settings && (
        <CollectionSettings
          collection={settings.collection}
          revision={settings.revision}
          catalog={collections}
          api={api}
          onClose={() => setSettings(null)}
          onApplied={({ revision, collection }) => {
            client.setQueryData<CollectionCatalog>(
              ["collections"],
              (previous) => {
                if (!previous || previous.revision !== settings.revision)
                  return previous;
                return {
                  revision,
                  collections: [
                    ...previous.collections.filter(
                      ({ name }) => name !== collection.name,
                    ),
                    { ...collection, isSystem: false },
                  ].sort((left, right) => left.name.localeCompare(right.name)),
                };
              },
            );
            if (!settings.collection) {
              setSelected(collection.name);
              setSearch("");
            }
            refreshSchema();
          }}
        />
      )}
      {snapshotRevision !== null && (
        <SchemaSnapshots
          api={api}
          revision={snapshotRevision}
          onClose={() => setSnapshotRevision(null)}
          onCatalogChanged={refreshSchema}
        />
      )}
    </div>
  );
}
