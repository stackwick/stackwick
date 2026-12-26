import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { InputIssue } from "../validation";

const errors = {
  invalid_json: [400, "Send a valid JSON request body."],
  invalid_collection: [400, "Check the collection definition."],
  invalid_snapshot: [400, "Send a complete version 1 schema snapshot."],
  invalid_rule: [400, "Check the API rule expression."],
  invalid_rule_preview: [
    400,
    "Choose a View or List rule, a record for View, and an existing application account or Anonymous.",
  ],
  invalid_rule_query: [
    400,
    "Send only one value per query parameter used by the API rule.",
  ],
  invalid_record: [400, "Check the record fields."],
  invalid_credentials: [400, "Check the account credentials."],
  invalid_pagination: [
    400,
    "Use a positive integer page and a perPage value from 1 to 100.",
  ],
  unauthorized: [
    401,
    "A valid session with permission for this operation is required.",
  ],
  collection_not_found: [404, "The collection was not found."],
  record_not_found: [404, "The record was not found."],
  not_found: [404, "The endpoint was not found."],
  create_conflict: [
    409,
    "The record could not be created because a unique value is already in use or the schema changed.",
  ],
  update_conflict: [
    409,
    "The record could not be updated because a unique value is already in use or the schema changed.",
  ],
  schema_conflict: [
    409,
    "The request conflicts with the current schema. Refresh the catalog and review the request.",
  ],
  last_admin: [409, "Create another admin before deleting the last admin."],
  relation_conflict: [
    409,
    "This record cannot be deleted while other records reference it.",
  ],
  payload_too_large: [413, "The request body exceeds the size limit."],
  internal_error: [500, "The request could not be completed."],
  not_ready: [503, "The database is not ready."],
  schema_unavailable: [
    503,
    "The collection schema is temporarily unavailable.",
  ],
  rule_preview_unavailable: [
    503,
    "The rule preview could not run. Try again later.",
  ],
  list_unavailable: [503, "Records could not be listed. Try again later."],
  view_unavailable: [503, "The record could not be loaded. Try again later."],
  create_unavailable: [
    503,
    "The record could not be created. Check whether it already exists before retrying.",
  ],
  update_unavailable: [
    503,
    "The record could not be updated. Check its current state before retrying.",
  ],
  delete_unavailable: [
    503,
    "The record could not be deleted. Check its current state before retrying.",
  ],
  login_unavailable: [503, "Sign-in is temporarily unavailable."],
  identity_unavailable: [503, "The account is temporarily unavailable."],
  logout_unavailable: [503, "Sign-out is temporarily unavailable."],
} as const;

type ApiErrorCode = keyof typeof errors;

interface ErrorOptions {
  message?: string;
  details?: readonly InputIssue[];
  offset?: number;
  status?: 401;
}

export function apiSuccess<T>(
  context: Context,
  data: T,
  status: 200 | 201 = 200,
) {
  return context.json({ data, error: null }, status);
}

export function apiError(
  context: Context,
  error: ApiErrorCode,
  options: ErrorOptions = {},
) {
  context.header("Cache-Control", "no-store");
  if (error === "unauthorized") context.header("WWW-Authenticate", "Bearer");
  const { message = errors[error][1], details, offset } = options;
  return context.json(
    {
      data: null,
      error: {
        code: error,
        message: details?.length
          ? details.map((issue) => issue.message)
          : [message],
        details: details?.length
          ? details.map(({ code, field, offset }) => ({ code, field, offset }))
          : undefined,
        offset,
      },
    },
    options.status ?? errors[error][0],
  );
}

export function limitJsonBody(maxSize: number) {
  return bodyLimit({
    maxSize,
    onError: (context) =>
      apiError(context, "payload_too_large", {
        message: `The request body must not exceed ${maxSize} bytes.`,
      }),
  });
}

export async function readJson(
  context: Context,
): Promise<{ value: unknown } | undefined> {
  try {
    return { value: await context.req.json() };
  } catch {
    return undefined;
  }
}
