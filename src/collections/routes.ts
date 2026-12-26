import { Hono } from "hono";
import { parseCredentials } from "../auth/account-input";
import { readCollectionIdentity } from "../auth/accounts";
import { resolveAdminSession } from "../auth/admins";
import { readBearerToken } from "../auth/request-session";
import {
  loginCollectionAccount,
  logoutCollectionSession,
} from "../auth/sessions";
import { ApiRuleError } from "../authorization/api-rule-lexer";
import {
  apiError,
  apiSuccess,
  limitJsonBody,
  readJson,
} from "../http/responses";
import { recordRoutes } from "../records/routes";
import {
  applyCollection,
  importCollectionSnapshot,
  updateCollection,
} from "../schema/apply-collection";
import {
  parseCollectionCreate,
  parseCollectionUpdate,
} from "../schema/collection-definition";
import {
  createSchemaSnapshot,
  parseCollectionSnapshotImport,
} from "../schema/snapshot";
import type { InputIssue } from "../validation";
import type { CollectionBindings } from "./bindings";
import { readCollectionCatalog } from "./catalog";
import { parseRulePreview, previewCollectionRule } from "./rule-preview";

const collectionRoutes = new Hono<{ Bindings: CollectionBindings }>();

collectionRoutes.get("/:collection?", async (context) => {
  context.header("Cache-Control", "no-store");
  const token = readBearerToken(context.req.header("Authorization"));
  try {
    const session = token
      ? await resolveAdminSession(context.env.DB, token)
      : null;
    if (!session) return apiError(context, "unauthorized");

    const name = context.req.param("collection");
    const catalog = await readCollectionCatalog(context.env.DB, name);
    if (name === undefined) {
      if (context.req.query("format") === "snapshot") {
        return apiSuccess(context, createSchemaSnapshot(catalog.collections));
      }
      return apiSuccess(context, catalog);
    }
    const [collection] = catalog.collections;
    if (!collection) return apiError(context, "collection_not_found");
    return apiSuccess(context, { revision: catalog.revision, collection });
  } catch {
    return apiError(context, "schema_unavailable");
  }
});

const limitCreateBody = limitJsonBody(8192);
const limitSnapshotBody = limitJsonBody(1024 * 1024);

collectionRoutes.post(
  "/",
  (context, next) =>
    context.req.query("format") === "snapshot"
      ? limitSnapshotBody(context, next)
      : limitCreateBody(context, next),
  async (context) => {
    context.header("Cache-Control", "no-store");
    const token = readBearerToken(context.req.header("Authorization"));
    try {
      const session = token
        ? await resolveAdminSession(context.env.DB, token)
        : null;
      if (!session) return apiError(context, "unauthorized");

      const body = await readJson(context);
      if (!body) return apiError(context, "invalid_json");
      const details: InputIssue[] = [];
      const report = (issue: InputIssue) => {
        details.push(issue);
      };
      if (context.req.query("format") === "snapshot") {
        const snapshot = parseCollectionSnapshotImport(body.value, report);
        if (!snapshot)
          return apiError(context, "invalid_snapshot", { details });
        const result = await importCollectionSnapshot(
          context.env.DB,
          snapshot,
          session.id,
        );
        if (result.status === "complete") {
          return apiSuccess(context, {
            revision: result.revision,
            applied: result.applied,
          });
        }
        if (result.status === "unauthorized")
          return apiError(context, "unauthorized");
        if (result.status === "invalid_relation")
          return apiError(context, "invalid_snapshot", {
            details: result.issues,
          });
        return apiError(context, "schema_conflict");
      }

      const collection = parseCollectionCreate(body.value, report);
      if (!collection)
        return apiError(context, "invalid_collection", { details });

      const result = await applyCollection(
        context.env.DB,
        collection,
        session.id,
      );
      if (result === "conflict") return apiError(context, "schema_conflict");
      if (result === "unauthorized") return apiError(context, "unauthorized");
      if (typeof result === "object")
        return apiError(context, "invalid_collection", {
          details: result.issues,
        });
      const { id, parentRevision: _parentRevision, ...definition } = collection;
      return apiSuccess(context, { collection: definition, revision: id }, 201);
    } catch {
      return apiError(context, "schema_unavailable");
    }
  },
);

collectionRoutes.patch("/:collection", limitCreateBody, async (context) => {
  context.header("Cache-Control", "no-store");
  const token = readBearerToken(context.req.header("Authorization"));
  try {
    const session = token
      ? await resolveAdminSession(context.env.DB, token)
      : null;
    if (!session) return apiError(context, "unauthorized");

    const name = context.req.param("collection");
    const catalog = await readCollectionCatalog(context.env.DB, name);
    if (catalog.collections[0]?.isSystem)
      return apiError(context, "invalid_collection", {
        message: "System collection definitions are read-only.",
      });
    const body = await readJson(context);
    if (!body) return apiError(context, "invalid_json");
    const details: InputIssue[] = [];
    const desired = parseCollectionUpdate(
      name,
      body.value,
      catalog.collections[0]?.kind ?? "base",
      (issue) => {
        details.push(issue);
      },
    );
    if (!desired) return apiError(context, "invalid_collection", { details });

    const result = await updateCollection(context.env.DB, desired, session.id);
    switch (result.status) {
      case "updated": {
        const {
          id,
          parentRevision: _parentRevision,
          ...definition
        } = result.collection;
        const rules =
          Object.keys(result.rules).length > 0 ? { rules: result.rules } : {};
        return apiSuccess(context, {
          collection: { ...definition, ...rules },
          revision: id,
        });
      }
      case "conflict":
        return apiError(context, "schema_conflict");
      case "invalid":
        return apiError(context, "invalid_collection", {
          message: "The schema change is unsupported or makes no changes.",
        });
      case "invalid_rule":
        return apiError(context, "invalid_rule", {
          offset: result.issues[0]?.offset,
          details: result.issues,
        });
      case "invalid_relation":
        return apiError(context, "invalid_collection", {
          details: result.issues,
        });
      case "missing":
        return apiError(context, "collection_not_found");
      case "unauthorized":
        return apiError(context, "unauthorized");
    }
  } catch {
    return apiError(context, "schema_unavailable");
  }
});

collectionRoutes.post(
  "/:collection/rules/preview",
  limitJsonBody(32 * 1024),
  async (context) => {
    context.header("Cache-Control", "no-store");
    const token = readBearerToken(context.req.header("Authorization"));
    try {
      const session = token
        ? await resolveAdminSession(context.env.DB, token)
        : null;
      if (!session) return apiError(context, "unauthorized");
      const body = await readJson(context);
      if (!body) return apiError(context, "invalid_json");
      const input = parseRulePreview(body.value);
      if (!input) return apiError(context, "invalid_rule_preview");
      const result = await previewCollectionRule(
        context.env.DB,
        session.id,
        context.req.param("collection"),
        input,
      );
      return typeof result === "string"
        ? apiError(context, result)
        : apiSuccess(context, result);
    } catch (error) {
      if (error instanceof ApiRuleError)
        return apiError(context, "invalid_rule", {
          message: error.message,
          offset: error.offset,
        });
      return apiError(context, "rule_preview_unavailable");
    }
  },
);

collectionRoutes.route("/", recordRoutes);

collectionRoutes.post(
  "/:collection/auth-with-password",
  limitCreateBody,
  async (context) => {
    context.header("Cache-Control", "no-store");
    const body = await readJson(context);
    if (!body) return apiError(context, "invalid_json");
    const credentials = parseCredentials(body.value);
    if (credentials.issues) return apiError(context, "invalid_credentials");

    try {
      const session = await loginCollectionAccount(
        context.env.DB,
        context.req.param("collection"),
        credentials.value,
        context.env.PASSWORD_PEPPER,
      );
      if (session === "collection_not_found")
        return apiError(context, "collection_not_found");
      if (!session)
        return apiError(context, "invalid_credentials", { status: 401 });
      return apiSuccess(context, session);
    } catch {
      return apiError(context, "login_unavailable");
    }
  },
);

collectionRoutes.get("/:collection/auth/me", async (context) => {
  context.header("Cache-Control", "no-store");
  const token = readBearerToken(context.req.header("Authorization"));
  try {
    const identity = await readCollectionIdentity(
      context.env.DB,
      context.req.param("collection"),
      token,
    );
    if (identity === "collection_not_found") return apiError(context, identity);
    if (identity === "schema_conflict") return apiError(context, identity);
    if (identity) return apiSuccess(context, identity);
    return apiError(context, "unauthorized");
  } catch {
    return apiError(context, "identity_unavailable");
  }
});

collectionRoutes.post("/:collection/auth/logout", async (context) => {
  context.header("Cache-Control", "no-store");
  const token = readBearerToken(context.req.header("Authorization"));
  try {
    const result = await logoutCollectionSession(
      context.env.DB,
      context.req.param("collection"),
      token,
    );
    if (result === "collection_not_found") return apiError(context, result);
    if (result === "revoked") return apiSuccess(context, null);
    return apiError(context, "unauthorized");
  } catch {
    return apiError(context, "logout_unavailable");
  }
});

export { collectionRoutes };
