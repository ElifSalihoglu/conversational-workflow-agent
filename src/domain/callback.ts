/** Topics a customer can be called back about. */
export const CALLBACK_TOPICS = ["Abschlag", "Rechnung", "Tarif"] as const;
export type CallbackTopic = (typeof CALLBACK_TOPICS)[number];

/** Preferred time windows for the callback. */
export const CALLBACK_WINDOWS = ["vormittags", "nachmittags"] as const;
export type CallbackWindow = (typeof CALLBACK_WINDOWS)[number];

export const isCallbackTopic = (value: unknown): value is CallbackTopic =>
  CALLBACK_TOPICS.some((topic) => topic === value);

export const isCallbackWindow = (value: unknown): value is CallbackWindow =>
  CALLBACK_WINDOWS.some((window) => window === value);
