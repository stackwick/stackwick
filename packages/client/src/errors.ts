export interface StackwickErrorDetail {
  code: string;
  field?: string;
  offset?: number;
}

export interface StackwickApiErrorInit {
  code: string;
  messages: readonly string[];
  details?: readonly StackwickErrorDetail[];
  offset?: number;
}

export class StackwickApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly messages: readonly string[];
  readonly details?: readonly StackwickErrorDetail[];
  readonly offset?: number;

  constructor(status: number, init: StackwickApiErrorInit) {
    super(init.messages.join(" ") || `Request failed (HTTP ${status}).`);
    this.name = "StackwickApiError";
    this.status = status;
    this.code = init.code;
    this.messages = Object.freeze([...init.messages]);
    this.details = init.details
      ? Object.freeze(
          init.details.map((detail) => Object.freeze({ ...detail })),
        )
      : undefined;
    this.offset = init.offset;
  }
}

export type StackwickResponseErrorReason = "invalid_json" | "invalid_envelope";

export class StackwickResponseError extends Error {
  readonly status: number;
  readonly reason: StackwickResponseErrorReason;

  constructor(status: number, reason: StackwickResponseErrorReason) {
    super(
      reason === "invalid_json"
        ? `Response body was not valid JSON (HTTP ${status}).`
        : `Response did not match the Stackwick API envelope (HTTP ${status}).`,
    );
    this.name = "StackwickResponseError";
    this.status = status;
    this.reason = reason;
  }
}
