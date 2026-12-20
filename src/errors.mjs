// Shared error type: every provider failure surfaces as MediaError with a stable `code`
// and an operator-facing `hint`, so MCP clients get actionable text instead of stack traces.
export class MediaError extends Error {
  constructor(code, message, { provider, retryable = false, retryAfterSeconds, requestId, taskId, hint, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "MediaError";
    this.code = code;
    this.provider = provider;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
    this.requestId = requestId;
    this.taskId = taskId;
    this.hint = hint;
  }

  toText() {
    const parts = [`[${this.provider ? this.provider.toUpperCase() + ":" : ""}${this.code}] ${this.message}`];
    if (this.taskId) parts.push(`task_id: ${this.taskId}`);
    if (this.requestId) parts.push(`requestId: ${this.requestId}`);
    if (this.retryAfterSeconds) parts.push(`retry after ${this.retryAfterSeconds}s`);
    if (this.hint) parts.push(this.hint);
    return parts.join(" | ");
  }
}

export function isAbortLike(e) {
  return Boolean(e) && (e.name === "AbortError" || e.name === "TimeoutError");
}
