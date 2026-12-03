/*
 * Fixed German reply templates of the Abschlag workflow. Every text the
 * customer sees during a workflow comes from here (or from the approved FAQ
 * catalog), never from the model. Text only: no logic and no dependencies.
 */

const euro = new Intl.NumberFormat("de-DE", {
  style: "currency",
  currency: "EUR",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export const WORKFLOW_MESSAGES = {
  ask: {
    amount: "Auf welchen Betrag möchten Sie Ihren Abschlag ändern?",
    kundennummer: "Bitte geben Sie Ihre Kundennummer an.",
    plz: "Bitte geben Sie Ihre PLZ an.",
  },
  invalid: {
    amount: "Bitte nennen Sie einen gültigen monatlichen Betrag in Euro, zum Beispiel „90 €“.",
    kundennummer: "Ich konnte keine gültige Kundennummer erkennen. Bitte geben Sie Ihre Kundennummer an (nur Ziffern).",
    plz: "Bitte geben Sie Ihre fünfstellige PLZ an.",
  },
  relativeAmount:
    "Eine Änderung um einen Betrag oder Prozentsatz kann ich nicht berechnen. Bitte nennen Sie den gewünschten neuen monatlichen Betrag, zum Beispiel „90 €“.",
  started: "Gerne.",
  authenticated: "Vielen Dank, Ihre Identität ist bestätigt.",
  authFailedRetry:
    "Die Angaben konnten nicht bestätigt werden. Bitte geben Sie Ihre Kundennummer und PLZ erneut an.",
  authFailedLocked:
    "Die Angaben konnten nicht bestätigt werden. Aus Sicherheitsgründen habe ich den Vorgang beendet. Bitte wenden Sie sich an unseren Kundenservice.",
  changed: (amount: number) =>
    `Ihr Abschlag wurde auf ${euro.format(amount)} geändert. Der neue Abschlag gilt ab dem nächsten Monat.`,
  noChange: (amount: number) =>
    `Ihr Abschlag beträgt bereits ${euro.format(amount)}. Es ist keine Änderung erforderlich.`,
  /** The operation had been applied before this message; the message itself is not acted on. */
  alreadyExecuted: "Diese Anfrage wurde bereits ausgeführt. Ihre letzte Nachricht habe ich dazu nicht mehr verarbeitet.",
  employeeCallback:
    "Der gewünschte Betrag weicht um mehr als 30 % von Ihrem aktuellen Abschlag ab. Diese Änderung kann ich nicht automatisch vornehmen – ein Mitarbeiter wird sich bei Ihnen melden.",
  cancelled: "Die Änderung wurde abgebrochen. Wie kann ich Ihnen sonst helfen?",
  amountUpdated: (amount: number) => `Der gewünschte Betrag ist jetzt ${euro.format(amount)}.`,
  /** After a side question: what is still needed to continue. */
  resume: {
    amount: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch den gewünschten Betrag.",
    kundennummer: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch Ihre Kundennummer.",
    plz: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch Ihre PLZ.",
  },
  notInFaq: "Dazu finde ich in den vorliegenden FAQ keine Information.",
  /** Everything is collected, but the customer asked to wait. */
  onHold: (amount: number) =>
    `Ihre Angaben für die Änderung auf ${euro.format(amount)} sind vollständig. Ich habe noch nichts geändert. Wenn ich fortfahren soll, schreiben Sie bitte „jetzt ändern“; zum Abbrechen „abbrechen“.`,
  /** A defer request while information is still missing. */
  deferNoted: "Verstanden, ich nehme noch keine Änderung vor, bis Sie es bestätigen.",
  /** A message that mixes a general question with transactional content: clarified, never answered or applied. */
  mixedIntent:
    "Ich bin nicht sicher, ob sich Ihre Nachricht auf die Änderung Ihres Abschlags oder auf eine allgemeine Frage bezieht. Bitte stellen Sie beides getrennt: Nennen Sie die Angabe für die Änderung oder stellen Sie Ihre Frage einzeln.",
  /** The same, with no workflow active: it may be about any action the agent offers. */
  mixedIntentIdle:
    "Ich bin nicht sicher, ob sich Ihre Nachricht auf ein Anliegen wie die Änderung Ihres Abschlags oder einen Rückruf oder auf eine allgemeine Frage bezieht. Bitte stellen Sie beides getrennt: Nennen Sie Ihr Anliegen oder stellen Sie Ihre Frage einzeln.",
  /** An idle message that is too vague to route. */
  unclear:
    "Ich bin nicht sicher, was Sie möchten. Ich kann Fragen zu Ihrem Abschlag beantworten, Ihren Abschlag ändern, einen Rückruf für Sie vereinbaren und allgemeine Fragen beantworten. Worum geht es Ihnen?",
  /** The general conversation model is unavailable for this message. */
  generalUnavailable: "Dazu kann ich Ihnen gerade keine Antwort geben. Bitte versuchen Sie es noch einmal.",
  /** The customer asked to continue a paused workflow. */
  resumed: "Gerne, wir machen mit der Änderung weiter.",
  /** The language model is unavailable for this message; nothing from it was used. */
  interpretationUnavailable:
    "Ich kann Ihre Nachricht gerade nicht auswerten. Bitte versuchen Sie es noch einmal oder nennen Sie den Wert direkt.",
} as const;
