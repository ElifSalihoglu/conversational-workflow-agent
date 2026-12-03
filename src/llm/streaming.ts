/*
 * Reading text out of a structured output that is still being written, for
 * drafts shown while an answer is generated. A draft is only a preview: the
 * complete response is validated as always, and its result replaces the draft.
 */

// Complete characters and escapes only: an escape that has half arrived is left for later.
const STRING_BODY = /^(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*/;

/** The value of a JSON string whose opening quote precedes `rest`, as far as it has arrived. */
export function partialJsonString(rest: string): string {
  return JSON.parse(`"${STRING_BODY.exec(rest)![0]}"`) as string;
}

/**
 * `text` up to its last finished sentence; empty if none is finished. Drafts are
 * cut here because every output guard matches within one sentence, so a guard
 * that passes on the draft cannot be overtaken by the rest of that sentence.
 */
export function completeSentences(text: string): string {
  return /^[\s\S]*[.!?](?=\s)/.exec(text)?.[0] ?? "";
}
