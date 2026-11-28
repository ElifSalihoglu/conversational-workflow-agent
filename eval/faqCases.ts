import { NOT_FAQ, type FaqClassification } from "../src/domain/faq";

export type FaqEvalCase = {
  readonly input: string;
  readonly expected: FaqClassification;
};

export const FAQ_EVAL_CASES: readonly FaqEvalCase[] = [
  { input: "Ab wann gilt mein neuer Abschlag?", expected: "abschlag-effective-date" },
  { input: "Ab welchem Monat wird der neue Abschlag wirksam?", expected: "abschlag-effective-date" },
  { input: "Gilt der neue Betrag sofort?", expected: "abschlag-effective-date" },
  { input: "Wann muss ich den neuen Betrag zum ersten Mal zahlen?", expected: "abschlag-effective-date" },

  { input: "Wie wird mein Abschlag berechnet?", expected: "abschlag-calculation" },
  { input: "Wovon hängt die Höhe meines Abschlags ab?", expected: "abschlag-calculation" },
  { input: "Basiert mein Abschlag auf meinem bisherigen Verbrauch?", expected: "abschlag-calculation" },
  { input: "Warum wurde mein Abschlag auf diesen Betrag festgelegt?", expected: "abschlag-calculation" },

  { input: "Wie oft kann ich meinen Abschlag ändern?", expected: "abschlag-change-frequency" },
  { input: "Kann ich den Betrag jeden Monat ändern?", expected: "abschlag-change-frequency" },
  { input: "Wann darf ich meinen Abschlag wieder ändern?", expected: "abschlag-change-frequency" },
  { input: "Gibt es eine Begrenzung, wie häufig ich den Abschlag anpassen kann?", expected: "abschlag-change-frequency" },

  { input: "Kann ich per PayPal bezahlen?", expected: NOT_FAQ },
  { input: "Wie kann ich meinen Vertrag kündigen?", expected: NOT_FAQ },
  { input: "Kann ich meine Bankverbindung ändern?", expected: NOT_FAQ },
  { input: "Warum ist meine Stromrechnung so hoch?", expected: NOT_FAQ },
  { input: "Wann bekomme ich meine Jahresabrechnung?", expected: NOT_FAQ },
  { input: "Kann ich meinen Abschlag auf 50 Euro ändern?", expected: NOT_FAQ },
  { input: "Mein Abschlag wurde doppelt abgebucht. Was soll ich tun?", expected: NOT_FAQ },
  { input: "Wie hoch wird mein Abschlag nächstes Jahr sein?", expected: NOT_FAQ },
];
