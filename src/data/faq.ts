import type { FaqCatalog, FaqId } from "../domain/faq";

/**
 * Approved FAQ content for the demonstration. All service information and
 * policies are fictional and written for this project; they do not describe
 * any real utility. Answers are stored verbatim and must not be paraphrased
 * or extended at runtime.
 */
export const FAQ: FaqCatalog = {
  "abschlag-effective-date": {
    id: "abschlag-effective-date",
    question: "Wann wird ein geänderter Abschlag wirksam?",
    answer: "Ein geänderter Abschlag wird zum Beginn des Folgemonats wirksam.",
  },
  "abschlag-calculation": {
    id: "abschlag-calculation",
    question: "Woraus ergibt sich die Höhe des Abschlags?",
    answer: "Die Höhe Ihres Abschlags orientiert sich an Ihrem Energieverbrauch im zurückliegenden Abrechnungsjahr.",
  },
  "abschlag-change-frequency": {
    id: "abschlag-change-frequency",
    question: "Wie häufig darf ich meinen Abschlag anpassen?",
    answer: "Pro Quartal ist eine Anpassung des Abschlags möglich.",
  },
};

/** Returns the approved answer text for a known FAQ entry. */
export function getFaqAnswer(id: FaqId): string {
  return FAQ[id].answer;
}
