import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallableRequest } from "firebase-functions/v2/https";

const rig = vi.hoisted(() => ({
  records: new Map<string, Record<string, unknown>>(),
  create: vi.fn(),
}));

vi.mock("firebase-admin/firestore", () => ({
  Timestamp: { now: () => new Date() },
  getFirestore: () => ({
    collection: () => ({ orderBy: () => ({ get: async () => ({ docs: [] }) }) }),
    doc: (path: string) => ({
      path,
      get: async () => ({ data: () => rig.records.get(path) }),
      set: async (value: Record<string, unknown>) => { rig.records.set(path, value); },
    }),
    runTransaction: async (run: (tx: {
      get: (ref: { path: string }) => Promise<{ data: () => unknown }>;
      set: (ref: { path: string }, value: Record<string, unknown>, options?: { merge?: boolean }) => void;
    }) => Promise<unknown>) => run({
      get: async ({ path }) => ({ data: () => rig.records.get(path) }),
      set: ({ path }, value, options) => {
        rig.records.set(path, options?.merge ? { ...rig.records.get(path), ...value } : value);
      },
    }),
  }),
}));

vi.mock("openai", () => ({
  default: class { responses = { create: rig.create }; },
  toFile: vi.fn(),
}));

import { assessMeetingClarity, generateMeetingNotes, summarizeVoiceContext } from "../functions/src/index";

const model = "gpt-6-luna";
const meetingId = "synthetic-model-migration";
const base = `users/owner/meetings/${meetingId}`;
const question = "Is De Beckart al bevestigd als zaal?";
const transcript = [
  "Noor: Ik stuur het draaiboek donderdag.",
  "Sam: Is De Beckart al bevestigd als zaal? We kunnen de uitnodiging pas versturen als de zaal vastligt.",
  "Kneut: Misschien kunnen jullie extra stoelen huren.",
  "Sam: Daar besluiten we nu niets over. De zaal is nog niet bevestigd.",
].join("\n");

function request(data: Record<string, unknown>): CallableRequest {
  return {
    auth: { uid: "owner", token: { email: "mjvermeltfoort@gmail.com", email_verified: true, firebase: { sign_in_provider: "google.com" } } },
    data,
  } as CallableRequest;
}

beforeEach(() => {
  rig.records.clear();
  rig.create.mockReset();
  vi.stubEnv("OPENAI_API_KEY", "synthetic-test-key");
});
afterEach(() => vi.unstubAllEnvs());

describe("Kneut text model migration", () => {
  it("requests strict notes and uses the new model in persisted and returned metadata", async () => {
    rig.records.set(`${base}/transcriptRuns/latest`, { text: transcript });
    rig.records.set(`${base}/kneut/latest`, { assessment: { questions: [{ id: "zaal", question, evidence: question }] } });
    rig.create.mockResolvedValueOnce({ output_text: JSON.stringify({
      summary: "Het draaiboek en de zaal zijn besproken.",
      decisions: [],
      actionItems: [{ description: "Draaiboek sturen", owner: "Noor", deadline: "donderdag" }],
      clarificationQuestions: [question],
    }) });

    const notes = await generateMeetingNotes.run(request({ meetingId }));

    expect(rig.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model,
      reasoning: { effort: "none" },
      text: { format: expect.objectContaining({ type: "json_schema", name: "meeting_notes", strict: true }) },
    }));
    expect(JSON.parse(rig.create.mock.calls[0][0].input[1].content[0].text)).toMatchObject({
      transcript,
      previouslyUnclear: [expect.objectContaining({ question })],
    });
    const expected = {
      model,
      decisions: [],
      actionItems: [{ description: "Draaiboek sturen", owner: "Noor", deadline: "donderdag", status: "ready" }],
      clarificationQuestions: [question],
    };
    expect(notes).toMatchObject(expected);
    expect(rig.records.get(`${base}/notes/latest`)).toMatchObject(expected);
  });

  it("requests strict clarification JSON without spending the existing output cap on reasoning", async () => {
    rig.create.mockResolvedValueOnce({ output_text: JSON.stringify({
      questions: [{ id: "", question, evidence: question }],
      transition: false,
    }) });

    const assessment = await assessMeetingClarity.run(request({ meetingId, text: transcript }));

    expect(rig.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model,
      reasoning: { effort: "none" },
      max_output_tokens: 2200,
      text: { format: expect.objectContaining({ type: "json_schema", name: "meeting_clarity", strict: true }) },
    }));
    expect(assessment).toEqual({ questions: [{ id: expect.any(String), question, evidence: question }], transition: false });
  });

  it("builds and caches a plain-text briefing with the replacement model", async () => {
    const summary = "Noor stuurt donderdag het draaiboek. De zaal is nog niet bevestigd. Over de stoelen is niets besloten.";
    rig.create.mockResolvedValueOnce({ output_text: summary });
    const input = request({ meetingId, runId: `brief-${"a".repeat(64)}`, sequence: 1, total: 1, text: transcript });

    await expect(summarizeVoiceContext.run(input)).resolves.toEqual({ summary });
    await expect(summarizeVoiceContext.run(input)).resolves.toEqual({ summary });

    expect(rig.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model,
      reasoning: { effort: "none" },
      max_output_tokens: 1800,
      input: JSON.stringify({ previousSummary: "", newTranscript: transcript, part: 1, total: 1 }),
    }));
  });
});
