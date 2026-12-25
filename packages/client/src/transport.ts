import {
  StackwickApiError,
  type StackwickApiErrorInit,
  StackwickResponseError,
} from "./errors.js";
import type { FetchLike } from "./types.js";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface TransportRequest {
  method: Method;
  path: string;
  body?: unknown;
  token?: string;
  signal?: AbortSignal;
  validate?: (data: unknown) => boolean;
}

interface Transport {
  request<Data>(request: TransportRequest): Promise<Data>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFailure(value: unknown): StackwickApiErrorInit | undefined {
  if (!isRecord(value)) return;
  const { code, message, details, offset } = value;
  if (typeof code !== "string" || code.length === 0) return;
  if (
    !Array.isArray(message) ||
    message.length === 0 ||
    !message.every((entry) => typeof entry === "string")
  )
    return;

  let parsedDetails: StackwickApiErrorInit["details"];
  if (details !== undefined) {
    if (!Array.isArray(details)) return;
    const normalized = [];
    for (const detail of details) {
      if (!isRecord(detail)) return;
      const { code: detailCode, field, offset: detailOffset } = detail;
      if (typeof detailCode !== "string" || detailCode.length === 0) return;
      if (field !== undefined && typeof field !== "string") return;
      if (
        detailOffset !== undefined &&
        (typeof detailOffset !== "number" || !Number.isFinite(detailOffset))
      )
        return;
      normalized.push({
        code: detailCode,
        ...(field !== undefined ? { field } : {}),
        ...(detailOffset !== undefined ? { offset: detailOffset } : {}),
      });
    }
    parsedDetails = normalized;
  }
  if (
    offset !== undefined &&
    (typeof offset !== "number" || !Number.isFinite(offset))
  )
    return;
  return {
    code,
    messages: message,
    ...(parsedDetails !== undefined ? { details: parsedDetails } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

async function readEnvelope<Data>(
  response: Response,
  { signal, validate }: TransportRequest,
): Promise<Data> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === "AbortError")
    )
      throw error;
    throw new StackwickResponseError(response.status, "invalid_json");
  }
  if (
    !isRecord(payload) ||
    !Object.hasOwn(payload, "data") ||
    !Object.hasOwn(payload, "error")
  )
    throw new StackwickResponseError(response.status, "invalid_envelope");

  if (response.ok) {
    if (payload.error !== null || (validate && !validate(payload.data)))
      throw new StackwickResponseError(response.status, "invalid_envelope");
    return payload.data as Data;
  }
  if (payload.data !== null)
    throw new StackwickResponseError(response.status, "invalid_envelope");
  const failure = parseFailure(payload.error);
  if (!failure)
    throw new StackwickResponseError(response.status, "invalid_envelope");
  throw new StackwickApiError(response.status, failure);
}

function createTransport(options: {
  baseUrl: string;
  fetch?: FetchLike;
}): Transport {
  if (
    typeof options.baseUrl !== "string" ||
    options.baseUrl.trim().length === 0
  )
    throw new TypeError("baseUrl must be a non-empty string.");
  if (options.fetch !== undefined && typeof options.fetch !== "function")
    throw new TypeError("fetch must be a function.");

  let url: URL;
  try {
    url = new URL(options.baseUrl);
  } catch {
    throw new TypeError("baseUrl must be an absolute HTTP(S) URL.");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href)
  )
    throw new TypeError(
      "baseUrl must be an absolute HTTP(S) URL without credentials, a query, or a fragment.",
    );
  const baseUrl = url.href.replace(/\/+$/, "");
  const fetchImplementation: FetchLike =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init));

  return {
    async request<Data>(request: TransportRequest): Promise<Data> {
      const { method, path, body, token, signal } = request;
      const headers: Record<string, string> = { Accept: "application/json" };
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      const hasBody = body !== undefined;
      if (hasBody) headers["Content-Type"] = "application/json";
      const init: RequestInit = {
        method,
        headers,
        redirect: "error",
        credentials: "omit",
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        ...(signal !== undefined ? { signal } : {}),
      };
      const response = await fetchImplementation(`${baseUrl}${path}`, init);
      return readEnvelope<Data>(response, request);
    },
  };
}

export { createTransport };
