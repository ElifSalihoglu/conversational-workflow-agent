/**
 * Only primitive values may be logged. This keeps whole objects (customers,
 * errors, requests) out of the logs by construction.
 */
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export type EventLogger = {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
};

export const noopLogger: EventLogger = { info() {}, error() {} };

/** Writes one JSON line per event; every line carries the requestId. */
export function createRequestLogger(requestId: string): EventLogger {
  const write = (stream: "log" | "error", event: string, fields: LogFields = {}) => {
    // Fixed keys are set last so fields cannot overwrite them.
    const entry = Object.assign(
      { time: new Date().toISOString(), event, requestId },
      fields,
      { event, requestId },
    );
    console[stream](JSON.stringify(entry));
  };
  return {
    info: (event, fields) => write("log", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

/** Returns a logger that adds `context` (e.g. conversationId) to every event. */
export function withFields(log: EventLogger, context: LogFields): EventLogger {
  return {
    info: (event, fields = {}) => log.info(event, { ...context, ...fields }),
    error: (event, fields = {}) => log.error(event, { ...context, ...fields }),
  };
}

/** Milliseconds since `start`, using the monotonic performance clock. */
export const elapsedMs = (start: number): number =>
  Math.round(performance.now() - start);

/**
 * Safe summary of an error: type names and upstream status/code only.
 * Messages and stacks are omitted because upstream messages can contain
 * fragments of credentials or user input.
 */
export function describeError(error: unknown): LogFields {
  const cause = error instanceof Error ? error.cause : undefined;
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    causeName: cause instanceof Error ? cause.name : null,
    causeStatus: readPrimitive(cause, "status"),
    causeCode: readPrimitive(cause, "code"),
  };
}

function readPrimitive(value: unknown, key: string): string | number | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" || typeof field === "number" ? field : null;
}
