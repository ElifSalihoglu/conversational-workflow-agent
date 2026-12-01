import type { CallbackTopic, CallbackWindow } from "../domain/callback";

/*
 * Fixed German reply templates of the callback workflow. Every text the
 * customer sees during it comes from here, from the shared workflow messages
 * (authentication) or from the approved FAQ catalog, never from the model.
 * Text only: no logic.
 */

export const CALLBACK_MESSAGES = {
  ask: {
    topic: "Wozu möchten Sie zurückgerufen werden? Zur Auswahl stehen Abschlag, Rechnung und Tarif.",
    window: "Wann passt Ihnen ein Rückruf am besten: vormittags oder nachmittags?",
  },
  /** After a side question: what is still needed to continue. */
  resume: {
    topic: "Um mit dem Rückruf fortzufahren, nennen Sie mir bitte noch das Thema: Abschlag, Rechnung oder Tarif.",
    window: "Um mit dem Rückruf fortzufahren, nennen Sie mir bitte noch den Zeitraum: vormittags oder nachmittags.",
    kundennummer: "Um mit dem Rückruf fortzufahren, nennen Sie mir bitte noch Ihre Kundennummer.",
    plz: "Um mit dem Rückruf fortzufahren, nennen Sie mir bitte noch Ihre PLZ.",
  },
  started: "Gerne, ich vereinbare einen Rückruf für Sie.",
  scheduled: (topic: CallbackTopic, window: CallbackWindow) =>
    `Ihr Rückruf zum Thema ${topic} ist für ${window} vorgemerkt. Wir melden uns bei Ihnen.`,
  /** Everything is collected, but the customer asked to wait. */
  onHold: (topic: CallbackTopic, window: CallbackWindow) =>
    `Ihre Angaben für den Rückruf zum Thema ${topic} (${window}) sind vollständig. Ich habe noch nichts vorgemerkt. Wenn ich fortfahren soll, schreiben Sie bitte „jetzt ausführen“; zum Abbrechen „abbrechen“.`,
  /** A defer request while information is still missing. */
  deferNoted: "Verstanden, ich merke den Rückruf erst vor, wenn Sie es bestätigen.",
  cancelled: "Der Rückruf wurde abgebrochen. Wie kann ich Ihnen sonst helfen?",
  resumed: "Gerne, wir machen mit dem Rückruf weiter.",
  mixedIntent:
    "Ich bin nicht sicher, ob sich Ihre Nachricht auf den Rückruf oder auf eine allgemeine Frage bezieht. Bitte stellen Sie beides getrennt: Nennen Sie die Angabe für den Rückruf oder stellen Sie Ihre Frage einzeln.",
} as const;
