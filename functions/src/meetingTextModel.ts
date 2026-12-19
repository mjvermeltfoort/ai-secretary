export const meetingTextModel = {
  model: "gpt-6-luna",
  // These text tasks do not need a reasoning budget. Preserve the existing
  // output caps for visible text and avoid extra latency during meetings.
  reasoning: { effort: "none" },
} as const;
