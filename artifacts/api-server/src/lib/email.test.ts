import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMeetingIcs,
  buildReminderEmail,
  formatMeetingDateNz,
  GraphRateLimitError,
  sendEmail,
} from "./email";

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

describe("formatMeetingDateNz", () => {
  it("formats a summer admin-entered timestamp in NZDT", () => {
    expect(formatMeetingDateNz("2026-12-17T09:00")).toBe(
      "Thursday, 17 December 2026 at 9:00 am NZDT",
    );
  });

  it("formats a winter admin-entered timestamp in NZST", () => {
    expect(formatMeetingDateNz("2026-07-15T09:00")).toBe(
      "Wednesday, 15 July 2026 at 9:00 am NZST",
    );
  });

  it("formats an explicitly offset UTC timestamp in New Zealand time", () => {
    expect(formatMeetingDateNz("2026-12-16T20:00:00Z")).toBe(
      "Thursday, 17 December 2026 at 9:00 am NZDT",
    );
  });

  it("formats a date-only string without a midnight time", () => {
    expect(formatMeetingDateNz("2026-12-17")).toBe("Thursday, 17 December 2026");
  });

  it("falls back cleanly when the date is TBD or blank", () => {
    expect(formatMeetingDateNz("TBD")).toBe("To be confirmed");
    expect(formatMeetingDateNz("   ")).toBe("To be confirmed");
  });
});

describe("buildReminderEmail", () => {
  it("renders a branded Kinetics Group card with formatted NZ date, populated goals, agenda preview, calendar note, and CTA", () => {
    const html = buildReminderEmail(
      "Alex",
      "AI Leaders Hub",
      "2026-12-17T09:00",
      [
        {
          timeframe: "30-day",
          status: "In Progress",
          comments: "Ship pilot workflow\nShare results with team",
        },
        {
          timeframe: "90-day",
          status: "New",
          comments: null,
        },
      ],
      {
        appUrl: "https://hubs.example.test",
        hasCalendarInvite: true,
        durationMinutes: 90,
        agenda: [
          {
            position: 1,
            title: "Member lightning demos",
            durationMinutes: 20,
            presenter: "Priya",
            description: "Quick walkthroughs of live workflows",
          },
          {
            position: 2,
            title: "Goal check-ins",
            durationMinutes: 30,
            presenter: null,
            description: null,
          },
        ],
      },
    );

    expect(html).toContain("<!--[if mso]>");
    expect(html).toContain("#14532d");
    expect(html).toContain("Kinetics Group");
    expect(html).toContain("Innovation Hubs");
    expect(html).toContain("Thursday, 17 December 2026 at 9:00 am NZDT");
    expect(html).toContain("90 min");
    expect(html).not.toContain("2026-12-17T09:00");
    expect(html).toContain("A calendar invite (meeting.ics) is attached to this email.");
    expect(html).toContain("Ship pilot workflow<br />Share results with team");
    expect(html).toContain("In Progress");
    expect(html).toContain("Agenda preview");
    expect(html).toContain("Member lightning demos");
    expect(html).toContain("20 min &middot; Priya");
    expect(html).toContain('href="https://hubs.example.test"');
    expect(html).toContain("Open Innovation Hubs");
  });

  it("shows a friendly empty-state prompt instead of an empty goals table when there are no open goals", () => {
    const html = buildReminderEmail(
      "Jordan",
      "Automation Hub",
      "TBD",
      [],
      { appUrl: "https://hubs.example.test" },
    );

    expect(html).toContain("To be confirmed");
    expect(html).toContain("don&rsquo;t have any open goals recorded right now");
    expect(html).not.toContain(">Timeframe</th>");
    expect(html).not.toContain("Agenda preview");
    expect(html).not.toContain("calendar invite (meeting.ics)");
  });

  it("safely HTML-escapes all dynamic fields and ignores unsafe CTA URLs", () => {
    const html = buildReminderEmail(
      `Sam <script>alert("x")</script>`,
      `R&D <Hub> "North"`,
      "2026-12-17T09:00",
      [
        {
          timeframe: `Q1 <tag>`,
          status: `In "Progress"`,
          comments: `<img src=x onerror=alert(1)>\nSecond & 'line'`,
        },
      ],
      {
        appUrl: "javascript:alert(1)",
        agenda: [
          {
            position: 1,
            title: `<b>Topic & Review</b>`,
            durationMinutes: 15,
            presenter: `O'Brien <lead>`,
            description: `Notes <script>bad()</script>`,
          },
        ],
      },
    );

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain("Sam &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("R&amp;D &lt;Hub&gt; &quot;North&quot;");
    expect(html).toContain("Q1 &lt;tag&gt;");
    expect(html).toContain("In &quot;Progress&quot;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;<br />Second &amp; &#039;line&#039;");
    expect(html).toContain("&lt;b&gt;Topic &amp; Review&lt;/b&gt;");
    expect(html).toContain("O&#039;Brien &lt;lead&gt;");
    expect(html).toContain("Notes &lt;script&gt;bad()&lt;/script&gt;");
  });

  it("renders Kambium palette and brand copy when brand is kambium", () => {
    const html = buildReminderEmail(
      "Taylor",
      "Kambium Leadership Hub",
      "2026-12-17T09:00",
      [],
      { appUrl: "https://hubs.example.test", brand: "kambium" },
    );

    expect(html).toContain("Kambium");
    expect(html).toContain("Kambium Innovation Hubs");
    expect(html).toContain("#073772");
    expect(html).toContain("#f4801f");
    expect(html).not.toContain("Kinetics Group");
    expect(html).not.toContain("#14532d");
  });
});