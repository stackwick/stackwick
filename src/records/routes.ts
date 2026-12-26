import { type Context, Hono } from "hono";
import {
  readBearerToken,
  resolveRequestSession,
} from "../auth/request-session";
import type { CollectionBindings } from "../collections/bindings";
import {
  apiError,
  apiSuccess,
  limitJsonBody,
  readJson,
} from "../http/responses";
import {
  type CollectionRequestContext,
  createCollectionRecord,
  deleteCollectionRecord,
  listCollectionRecords,
  type RecordApiResult,
  updateCollectionRecord,
  viewCollectionRecord,
} from "./api";
import { parseRecordListOptions } from "./list-options";
import { parseRecordPage } from "./pagination";

interface RecordRouteEnvironment {
  Bindings: CollectionBindings;
  Variables: {
    recordRequest: CollectionRequestContext | null;
  };
}

const recordRoutes = new Hono<RecordRouteEnvironment>();

recordRoutes.use("*", async (context, next) => {
  context.header("Cache-Control", "no-store");
  try {
    const authorization = context.req.header("Authorization");
    const token = readBearerToken(authorization);
    const session = token
      ? await resolveRequestSession(context.env.DB, token)
      : null;
    if (authorization !== undefined && !session) {
      return apiError(context, "unauthorized");
    }
    context.set("recordRequest", {
      db: context.env.DB,
      session,
      passwordPepper: context.env.PASSWORD_PEPPER,
      ruleRequest: {
        method: context.req.raw.method,
        query: new URL(context.req.url).searchParams,
      },
    });
  } catch {
    context.set("recordRequest", null);
  }
  await next();
});

function getRecordRequest(
  context: Context<RecordRouteEnvironment>,
): CollectionRequestContext {
  const request = context.get("recordRequest");
  if (!request) throw new Error("Record request context is unavailable");
  return request;
}

function respond<T>(
  context: Context<RecordRouteEnvironment>,
  result: RecordApiResult<T>,
) {
  if (result.status === "deleted") return apiSuccess(context, null);
  if (result.status === "error") {
    return apiError(context, result.error, { details: result.details });
  }
  return apiSuccess(context, result.value, result.created ? 201 : 200);
}

recordRoutes.get("/:collection/records", async (context) => {
  try {
    const page = parseRecordPage(
      context.req.query("page"),
      context.req.query("perPage"),
    );
    if (page.issues) {
      return apiError(context, "invalid_pagination", { details: page.issues });
    }
    const request = getRecordRequest(context);
    const options = parseRecordListOptions(request.ruleRequest.query);
    if (options.issues)
      return apiError(context, "invalid_list_query", {
        details: options.issues,
      });
    const result = await listCollectionRecords(
      request,
      context.req.param("collection"),
      page.value,
      options.value,
    );
    return respond(context, result);
  } catch {
    return apiError(context, "list_unavailable");
  }
});

recordRoutes.get("/:collection/records/:id", async (context) => {
  try {
    const result = await viewCollectionRecord(
      getRecordRequest(context),
      context.req.param("collection"),
      context.req.param("id"),
    );
    return respond(context, result);
  } catch {
    return apiError(context, "view_unavailable");
  }
});

recordRoutes.post(
  "/:collection/records",
  limitJsonBody(8192),
  async (context) => {
    try {
      const body = await readJson(context);
      if (!body) return apiError(context, "invalid_json");
      const result = await createCollectionRecord(
        getRecordRequest(context),
        context.req.param("collection"),
        body.value,
      );
      return respond(context, result);
    } catch {
      return apiError(context, "create_unavailable");
    }
  },
);

recordRoutes.patch(
  "/:collection/records/:id",
  limitJsonBody(8192),
  async (context) => {
    try {
      const body = await readJson(context);
      if (!body) return apiError(context, "invalid_json");
      const result = await updateCollectionRecord(
        getRecordRequest(context),
        context.req.param("collection"),
        context.req.param("id"),
        body.value,
      );
      return respond(context, result);
    } catch {
      return apiError(context, "update_unavailable");
    }
  },
);

recordRoutes.delete("/:collection/records/:id", async (context) => {
  try {
    const result = await deleteCollectionRecord(
      getRecordRequest(context),
      context.req.param("collection"),
      context.req.param("id"),
    );
    return respond(context, result);
  } catch {
    return apiError(context, "delete_unavailable");
  }
});

export { recordRoutes };
