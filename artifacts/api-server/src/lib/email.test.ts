import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMeetingIcs, GraphRateLimitError, sendEmail } from "./email";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Microsoft Graph send pacing", () => {
  it("exposes the provider's Retry-After interval without accepting a throttled email", async () => {
    vi.stubEnv("EMAIL_PROVIDER", "graph");
    vi.stubEnv("GRAPH_TENANT_ID", "test-tenant");
    vi.stubEnv("GRAPH_CLIENT_ID", "test-client");
    vi.stubEnv("GRAPH_CLIENT_SECRET", "not-a-real-secret");
    vi.stubEnv("GRAPH_SENDER_EMAIL", "sender@example.test");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "12" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(sendEmail({ to: "recipient@example.test", subject: "Invitation", html: "Test" }))
      .rejects.toMatchObject({ name: GraphRateLimitError.name, retryAfterSeconds: 12 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A different email must not sit in an HTTP request for the full backoff.
    await expect(sendEmail({ to: "other@example.test", subject: "Invitation", html: "Test" }))
      .rejects.toMatchObject({ name: GraphRateLimitError.name });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("buildMeetingIcs", () => {
  it("interprets an admin-entered winter meeting time in Pacific/Auckland", async () => {
    const value = await buildMeetingIcs({
      meetingId: 1,
      circleName: "Test Hub",
      dateIso: "2026-07-15T09:00",
      agenda: [],
    });

    expect(value).toContain("DTSTART:20260714T210000Z");
  });

  it("automatically applies New Zealand daylight saving time", async () => {
    const value = await buildMeetingIcs({
      meetingId: 2,
      circleName: "Test Hub",
      dateIso: "2026-01-15T09:00",
      agenda: [],
    });

    expect(value).toContain("DTSTART:20260114T200000Z");
  });

  it("preserves explicitly offset timestamps", async () => {
    const value = await buildMeetingIcs({
      meetingId: 3,
      circleName: "Test Hub",
      dateIso: "2026-07-15T09:00:00+12:00",
      agenda: [],
    });

    expect(value).toContain("DTSTART:20260714T210000Z");
  });

  it("uses the explicit meeting duration instead of agenda totals", async () => {
    const value = await buildMeetingIcs({
      meetingId: 4,
      circleName: "Test Hub",
      dateIso: "2026-07-15T09:00",
      durationMinutes: 90,
      agenda: [{
        position: 1,
        title: "Short agenda item",
        durationMinutes: 15,
        presenter: null,
        description: null,
      }],
    });

    expect(value).toContain("DURATION:PT90M");
  });
});