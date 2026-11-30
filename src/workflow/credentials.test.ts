import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EventLogger, LogFields } from "../observability/logger";
import {
  MAX_AUTH_ATTEMPTS,
  authenticateStep,
  credentialSecrets,
  initialCredentials,
  isValidKundennummer,
  isValidPlz,
  mergeCredentials,
  missingCredentialSlots,
  reclassifyCredentials,
} from "./credentials";
import type { CredentialState } from "./types";

// Only the pure shared module is covered here. Behavior through the Abschlag workflow
// (replies, lockout reply, interpreter candidates) is covered by the existing workflow tests.

function recordingLogger() {
  const events: { event: string; fields: LogFields }[] = [];
  const log: EventLogger = {
    info: (event, fields = {}) => void events.push({ event, fields }),
    error: (event, fields = {}) => void events.push({ event, fields }),
  };
  return { log, events };
}

const collecting = (kundennummer: string | null, plz: string | null): CredentialState => ({
  status: "collecting",
  kundennummer,
  plz,
});

describe("authenticateStep", () => {
  it("does nothing while credentials are incomplete or the customer is already authenticated", () => {
    const { log, events } = recordingLogger();
    assert.deepEqual(authenticateStep({ credentials: collecting("48213", null), failedAuthAttempts: 0 }, "op", log), {
      kind: "skipped",
    });
    assert.deepEqual(
      authenticateStep({ credentials: { status: "authenticated", customerId: "48213" }, failedAuthAttempts: 0 }, "op", log),
      { kind: "skipped" },
    );
    assert.deepEqual(events, []);
  });

  it("replaces matching credentials by the customer id", () => {
    const step = authenticateStep({ credentials: collecting("48213", "50667"), failedAuthAttempts: 1 }, "op", recordingLogger().log);
    assert.equal(step.kind, "authenticated");
    if (step.kind !== "authenticated") return;
    assert.deepEqual(step.credentials, { status: "authenticated", customerId: "48213" });
    assert.equal(step.customer.abschlag, 80);
  });

  it("clears credentials and counts the failure, then locks at the maximum", () => {
    const wrong = collecting("48213", "11111");
    const retry = authenticateStep({ credentials: wrong, failedAuthAttempts: 0 }, "op", recordingLogger().log);
    assert.deepEqual(retry, { kind: "retry", credentials: initialCredentials(), failedAuthAttempts: 1 });
    const locked = authenticateStep({ credentials: wrong, failedAuthAttempts: MAX_AUTH_ATTEMPTS - 1 }, "op", recordingLogger().log);
    assert.deepEqual(locked, { kind: "locked" });
  });

  it("never logs credential values", () => {
    const { log, events } = recordingLogger();
    authenticateStep({ credentials: collecting("48213", "11111"), failedAuthAttempts: MAX_AUTH_ATTEMPTS - 1 }, "op-1", log);
    assert.deepEqual(events, [
      { event: "authentication.result", fields: { success: false, operationId: "op-1" } },
      { event: "workflow.completed", fields: { outcome: "authentication_locked", operationId: "op-1" } },
    ]);
  });
});

describe("credential state helpers", () => {
  it("validates Kundennummer and PLZ formats", () => {
    assert.ok(isValidKundennummer("48213"));
    assert.ok(isValidKundennummer("048213"));
    assert.ok(!isValidKundennummer("12"));
    assert.ok(!isValidKundennummer("10.001"));
    assert.ok(isValidPlz("50667"));
    assert.ok(!isValidPlz("2009"));
    assert.ok(!isValidPlz("506670"));
  });

  it("lists missing slots in asking order and the values held", () => {
    assert.deepEqual(missingCredentialSlots(initialCredentials()), ["kundennummer", "plz"]);
    assert.deepEqual(missingCredentialSlots(collecting("48213", null)), ["plz"]);
    assert.deepEqual(missingCredentialSlots({ status: "authenticated", customerId: "48213" }), []);
    assert.deepEqual(credentialSecrets(collecting(null, "50667")), ["50667"]);
    assert.deepEqual(credentialSecrets({ status: "authenticated", customerId: "48213" }), ["48213"]);
  });

  it("ignores candidates once authenticated and rejects invalid values", () => {
    const { log } = recordingLogger();
    const authenticated: CredentialState = { status: "authenticated", customerId: "48213" };
    assert.equal(mergeCredentials(authenticated, { plz: "99999" }, log).credentials, authenticated);
    const merged = mergeCredentials(collecting(null, null), { kundennummer: "12", plz: "50667" }, log);
    assert.deepEqual(merged.credentials, collecting(null, "50667"));
    assert.equal(merged.rejected, "kundennummer");
  });

  it("reclassifies only into an empty slot and returns the same object otherwise", () => {
    const { log } = recordingLogger();
    assert.deepEqual(reclassifyCredentials(collecting("50667", null), "plz", log), collecting(null, "50667"));
    const full = collecting("48213", "50667");
    assert.equal(reclassifyCredentials(full, "plz", log), full);
    assert.equal(reclassifyCredentials(full, null, log), full);
  });
});
