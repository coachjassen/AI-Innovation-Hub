import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  db,
  attendeesTable,
  circlesTable,
  hubRegistrationsTable,
  magicTokensTable,
  meetingInviteesTable,
  meetingResponsesTable,
  meetingsTable,
} from "@workspace/db";

// Spy on the outbound mailer while keeping the real .ics / HTML builders so the
// confirmation path actually executes. sendEmail itself no-ops in POC mode (no
// SMTP env), exactly the environment we want to prove never throws.
vi.mock("../lib/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/email")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ sent: true as const })) };
});

vi.mock("../lib/objectStorage", () => ({
  ObjectStorageService: class {
    async getObjectEntityFile() {
      return { download: async () => [Buffer.from("sample invitation file")] };
    }
  },
  ObjectNotFoundError: class ObjectNotFoundError extends Error {},
}));

import app from "../app";
import { sendEmail, GraphRateLimitError } from "../lib/email";

const sendEmailMock = sendEmail as unknown as Mock;

const ADMIN_EMAIL = "admin@demo.com";
const ATTENDEE_EMAIL = "marcus@techvision.com";
const LATE_REGISTRATION_EMAIL = `late-registration-${process.pid}@example.test`;

let server: Server;
let baseUrl: string;
let adminCookie: string;
let attendeeCookie: string;
let meetingId: number;
let attendeeId: number;
let adminId: number;
let oneOffCircleId: number;
let oneOffMeetingId: number;
let oneOffAttendeeId: number;
const ONE_OFF_TOKEN = "a".repeat(64);
const CIRCLE_ID = 1; // both demo admin and attendees live in circle 1

interface ApiResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  setCookie: string | null;
}

// Drive the app the way the Replit proxy does: HTTPS-terminated upstream. The
// session cookie is Secure, so express-session only emits it when it believes
// the request arrived over TLS; X-Forwarded-Proto + `trust proxy` makes that
// true. We track the cookie by hand so the Secure attribute never blocks replay
// over the in-process HTTP listener.
async function api(
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { "X-Forwarded-Proto": "https" };
  if (opts.cookie) headers["Cookie"] = opts.cookie;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const setCookieHeader = res.headers.get("set-cookie");
  const setCookie = setCookieHeader ? setCookieHeader.split(";")[0] : null;

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  return { status: res.status, body, setCookie };
}

async function login(email: string): Promise<string> {
  sendEmailMock.mockClear();
  const requested = await api("POST", "/api/auth/request-link", { body: { email } });
  expect(requested.status, `sign-in link for ${email} should be requested`).toBe(200);
  expect(requested.setCookie, "requesting a sign-in link must not create a session").toBeNull();

  const emailHtml = (sendEmailMock.mock.calls.at(-1)?.[0] as { html?: string } | undefined)?.html;
  const href = emailHtml?.match(/href="([^"]+)"/)?.[1];
  expect(href, "a sign-in email should contain a link").toBeTruthy();
  const token = new URL(href as string).searchParams.get("token");
  expect(token).toBeTruthy();

  const verified = await api("POST", "/api/auth/verify", { body: { token } });
  expect(verified.status, `sign-in link for ${email} should verify`).toBe(200);
  expect(verified.setCookie, `verified sign-in for ${email} should set a session cookie`).toBeTruthy();
  return verified.setCookie as string;
}

beforeAll(async () => {
  process.env.SMTP_HOST = "smtp.test";
  process.env.SMTP_USER = "test-user";
  process.env.SMTP_PASS = "test-password";
  process.env.SMTP_FROM = "hubs@example.test";
  process.env.APP_URL = "https://hubs.example.test";
  const demoAttendees = await db
    .select({ id: attendeesTable.id })
    .from(attendeesTable)
    .where(inArray(attendeesTable.email, [ADMIN_EMAIL, ATTENDEE_EMAIL]));
  if (demoAttendees.length > 0) {
    await db.delete(magicTokensTable).where(inArray(magicTokensTable.attendeeId, demoAttendees.map((attendee) => attendee.id)));
  }
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;

  adminCookie = await login(ADMIN_EMAIL);
  attendeeCookie = await login(ATTENDEE_EMAIL);

  const attendees = await api("GET", `/api/attendees?circleId=${CIRCLE_ID}`, { cookie: adminCookie });
  expect(attendees.status).toBe(200);
  attendeeId = attendees.body.find((attendee: { email: string }) => attendee.email === ATTENDEE_EMAIL)?.id;
  adminId = attendees.body.find((attendee: { email: string; role: string }) =>
    attendee.email === ADMIN_EMAIL && attendee.role === "admin",
  )?.id;
  expect(attendeeId).toBeTruthy();
  expect(adminId).toBeTruthy();

  const created = await api("POST", "/api/meetings", {
    cookie: adminCookie,
    body: {
      circleId: CIRCLE_ID,
      date: "2030-01-15T17:00:00.000Z",
      durationMinutes: 90,
      notes: "rsvp/agenda test",
    },
  });
  expect(created.status).toBe(201);
  expect(created.body.durationMinutes).toBe(90);
  meetingId = created.body.id;

  const [oneOffCircle] = await db
    .insert(circlesTable)
    .values({ name: `One-off invitation test ${Date.now()}`, cadence: "one-off", status: "active" })
    .returning({ id: circlesTable.id });
  oneOffCircleId = oneOffCircle.id;
  const [oneOffAttendee] = await db
    .insert(attendeesTable)
    .values({
      name: "One-off invitation recipient",
      email: `one-off-recipient-${Date.now()}@example.test`,
      company: "Test company",
      role: "attendee",
      circleId: oneOffCircleId,
    })
    .returning({ id: attendeesTable.id });
  oneOffAttendeeId = oneOffAttendee.id;

  const oneOffCreated = await api("POST", "/api/meetings", {
    cookie: adminCookie,
    body: { circleId: oneOffCircleId, date: "2030-02-15T17:00:00.000Z" },
  });
  expect(oneOffCreated.status).toBe(201);
  oneOffMeetingId = oneOffCreated.body.id;
});

afterAll(async () => {
  // Cascades remove agenda items, invitees, and responses created during the test.
  if (meetingId) {
    await api("DELETE", `/api/meetings/${meetingId}`, { cookie: adminCookie });
  }
  if (oneOffMeetingId) {
    await db.delete(meetingsTable).where(eq(meetingsTable.id, oneOffMeetingId));
  }
  if (oneOffAttendeeId) {
    await db.delete(attendeesTable).where(eq(attendeesTable.id, oneOffAttendeeId));
  }
  if (oneOffCircleId) {
    await db.delete(circlesTable).where(eq(circlesTable.id, oneOffCircleId));
  }
  await db.delete(hubRegistrationsTable).where(eq(hubRegistrationsTable.email, LATE_REGISTRATION_EMAIL));
  await db.delete(attendeesTable).where(eq(attendeesTable.email, LATE_REGISTRATION_EMAIL));
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

describe("meeting invitee selection", () => {
  it("starts a new meeting with no invitees, hides it from attendees, and forbids an RSVP", async () => {
    const invitees = await api("GET", `/api/meetings/${meetingId}/invitees`, { cookie: adminCookie });
    expect(invitees.status).toBe(200);
    expect(invitees.body.find((invitee: { attendeeId: number }) => invitee.attendeeId === attendeeId)?.invited).toBe(false);

    const attendeeMeetings = await api("GET", "/api/meetings", { cookie: attendeeCookie });
    expect(attendeeMeetings.status).toBe(200);
    expect(attendeeMeetings.body.some((meeting: { id: number }) => meeting.id === meetingId)).toBe(false);

    const rsvp = await api("PUT", `/api/meetings/${meetingId}/response`, {
      cookie: attendeeCookie,
      body: { status: "attending" },
    });
    expect(rsvp.status).toBe(403);
  });

  it("lets an admin select valid attendees, rejects ineligible selections, and exposes only the selected roster", async () => {
    const nonAdminRead = await api("GET", `/api/meetings/${meetingId}/invitees`, { cookie: attendeeCookie });
    expect(nonAdminRead.status).toBe(403);

    const invalidSelection = await api("PUT", `/api/meetings/${meetingId}/invitees`, {
      cookie: adminCookie,
      body: { attendeeIds: [adminId] },
    });
    expect(invalidSelection.status).toBe(400);

    sendEmailMock.mockClear();
    const saved = await api("PUT", `/api/meetings/${meetingId}/invitees`, {
      cookie: adminCookie,
      body: { attendeeIds: [attendeeId] },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.find((invitee: { attendeeId: number }) => invitee.attendeeId === attendeeId)?.invited).toBe(true);
    expect(sendEmailMock).not.toHaveBeenCalled();

    const roster = await api("GET", `/api/meetings/${meetingId}/responses`, { cookie: adminCookie });
    expect(roster.status).toBe(200);
    expect(roster.body).toHaveLength(1);
    expect(roster.body[0]).toMatchObject({ attendeeId, status: "no_response" });

    const attendeeMeetings = await api("GET", "/api/meetings", { cookie: attendeeCookie });
    expect(attendeeMeetings.status).toBe(200);
    expect(attendeeMeetings.body.find((meeting: { id: number }) => meeting.id === meetingId)).toMatchObject({
      totalInvited: 1,
    });

    const sent = await api("POST", `/api/meetings/${meetingId}/recurring-invitations/send`, { cookie: adminCookie });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ sentCount: 1, failures: [] });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const [invitationEmail] = sendEmailMock.mock.calls[0] as [{
      html: string;
      attachments?: Array<{ filename: string; content: string }>;
    }];
    const rsvpToken = invitationEmail.html.match(/meeting-rsvp\/([a-f0-9]{64})/i)?.[1];
    expect(rsvpToken).toBeTruthy();
    expect(invitationEmail.html).toContain("RSVP to this meeting");
    expect(invitationEmail.attachments?.[0]?.filename).toBe("meeting.ics");
    expect(invitationEmail.attachments?.[0]?.content).toContain("BEGIN:VCALENDAR");

    const publicRsvp = await api("GET", `/api/meeting-rsvp/${rsvpToken}`);
    expect(publicRsvp.status).toBe(200);
    expect(publicRsvp.body).toMatchObject({
      meetingId,
      attendeeName: expect.any(String),
      status: "no_response",
    });

    const submittedRsvp = await api("PUT", `/api/meeting-rsvp/${rsvpToken}`, {
      body: { status: "attending" },
    });
    expect(submittedRsvp.status).toBe(200);
    expect(submittedRsvp.body.status).toBe("attending");

    const updatedRoster = await api("GET", `/api/meetings/${meetingId}/responses`, { cookie: adminCookie });
    expect(updatedRoster.status).toBe(200);
    expect(updatedRoster.body[0]).toMatchObject({ attendeeId, status: "attending" });

    const invalidPublicRsvp = await api("GET", `/api/meeting-rsvp/${"c".repeat(64)}`);
    expect(invalidPublicRsvp.status).toBe(404);

    sendEmailMock.mockClear();
    const manual = await api("PUT", `/api/meetings/${meetingId}/invitees/${attendeeId}/response`, {
      cookie: adminCookie, body: { status: "not_attending" },
    });
    expect(manual.status).toBe(200);
    expect(manual.body.responseStatus).toBe("not_attending");
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect((await api("GET", `/api/meetings/${meetingId}/responses`, { cookie: adminCookie })).body[0].status).toBe("not_attending");
    expect((await api("GET", `/api/meetings?circleId=${CIRCLE_ID}`, { cookie: adminCookie })).body.find((row: { id: number }) => row.id === meetingId).notAttendingCount).toBe(1);

    const kept = await api("PUT", `/api/meetings/${meetingId}/invitees`, {
      cookie: adminCookie, body: { attendeeIds: [] },
    });
    expect(kept.status).toBe(200);
    expect(kept.body.find((row: { attendeeId: number }) => row.attendeeId === attendeeId)).toMatchObject({
      invited: true, responseStatus: "not_attending", invitationSendCount: 1,
    });
    expect(sendEmailMock).not.toHaveBeenCalled();

    const denied = await api("PUT", `/api/meetings/${meetingId}/invitees/${attendeeId}/response`, {
      cookie: attendeeCookie, body: { status: "attending" },
    });
    expect(denied.status).toBe(403);
    expect((await api("POST", `/api/meetings/${meetingId}/recurring-invitations/send`, { cookie: attendeeCookie })).status).toBe(403);
    expect((await api("POST", `/api/meetings/${meetingId}/recurring-invitations/${attendeeId}/resend`, { cookie: attendeeCookie })).status).toBe(403);
    expect((await api("POST", `/api/meetings/${oneOffMeetingId}/recurring-invitations/send`, { cookie: adminCookie })).status).toBe(400);
    expect((await api("POST", `/api/meetings/${meetingId}/recurring-invitations/${adminId}/resend`, { cookie: adminCookie })).status).toBe(404);

    const duplicateSend = await api("POST", `/api/meetings/${meetingId}/recurring-invitations/send`, { cookie: adminCookie });
    expect(duplicateSend.body).toMatchObject({ sentCount: 0, failures: [] });
    expect(sendEmailMock).not.toHaveBeenCalled();

    const failedReminder = (() => {
      sendEmailMock.mockResolvedValueOnce({ sent: false });
      return api("POST", `/api/meetings/${meetingId}/recurring-invitations/${attendeeId}/resend`, { cookie: adminCookie });
    })();
    expect((await failedReminder).body).toMatchObject({ sentCount: 0, failures: [expect.any(Object)] });
    expect((await api("GET", `/api/meeting-rsvp/${rsvpToken}`)).status).toBe(200);
    sendEmailMock.mockClear();

    const reminder = await api("POST", `/api/meetings/${meetingId}/recurring-invitations/${attendeeId}/resend`, { cookie: adminCookie });
    expect(reminder.body).toMatchObject({ sentCount: 1, failures: [] });
    const reminderToken = (sendEmailMock.mock.calls[0]?.[0] as { html: string }).html.match(/meeting-rsvp\/([a-f0-9]{64})/i)?.[1];
    expect(reminderToken).toBeTruthy();
    expect(reminderToken).not.toBe(rsvpToken);
    expect((await api("GET", `/api/meeting-rsvp/${rsvpToken}`)).body.status).toBe("not_attending");
    expect((await api("GET", `/api/meeting-rsvp/${reminderToken}`)).body.status).toBe("not_attending");
    expect((await api("PUT", `/api/meeting-rsvp/${rsvpToken}`, { body: { status: "attending" } })).status).toBe(200);
    expect((await api("GET", `/api/meetings/${meetingId}/invitees`, { cookie: adminCookie })).body.find((row: { attendeeId: number }) => row.attendeeId === attendeeId).invitationSendCount).toBe(2);

    sendEmailMock.mockClear();
    const cleared = await api("PUT", `/api/meetings/${meetingId}/invitees/${attendeeId}/response`, {
      cookie: adminCookie, body: { status: "no_response" },
    });
    expect(cleared.body.responseStatus).toBe("no_response");
    expect((await api("GET", `/api/meetings/${meetingId}/responses`, { cookie: adminCookie })).body[0].status).toBe("no_response");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("does not send email when an admin changes a meeting date and time", async () => {
    sendEmailMock.mockClear();

    const updated = await api("PATCH", `/api/meetings/${meetingId}`, {
      cookie: adminCookie,
      body: { date: "2026-09-30T10:00", durationMinutes: 75 },
    });

    expect(updated.status).toBe(200);
    expect(updated.body.date).toBe("2026-09-30T10:00");
    expect(updated.body.durationMinutes).toBe(75);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("promotes a registration made after meeting creation and invites it idempotently", async () => {
    const [registration] = await db
      .insert(hubRegistrationsTable)
      .values({
        circleId: CIRCLE_ID,
        name: "Late Registration",
        email: LATE_REGISTRATION_EMAIL,
        company: "Late Company",
      })
      .returning();

    const unauthorized = await api(
      "POST",
      `/api/meetings/${meetingId}/registrations/${registration.id}`,
      { cookie: attendeeCookie },
    );
    expect(unauthorized.status).toBe(403);

    sendEmailMock.mockClear();
    const added = await api(
      "POST",
      `/api/meetings/${meetingId}/registrations/${registration.id}`,
      { cookie: adminCookie },
    );
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      attendeeName: "Late Registration",
      attendeeEmail: LATE_REGISTRATION_EMAIL,
      attendeeCompany: "Late Company",
      invited: true,
      invitationSendCount: 1,
    });
    expect(added.body.invitationSentAt).toBeTruthy();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const [invitation] = sendEmailMock.mock.calls[0] as [{
      to: string;
      html: string;
      attachments?: Array<{ filename: string; content: string }>;
    }];
    expect(invitation.to).toBe(LATE_REGISTRATION_EMAIL);
    expect(invitation.html).toContain("meeting-rsvp/");
    expect(invitation.attachments?.[0]?.filename).toBe("meeting.ics");

    const [promoted] = await db
      .select()
      .from(hubRegistrationsTable)
      .where(eq(hubRegistrationsTable.id, registration.id));
    expect(promoted.attendeeId).toBe(added.body.attendeeId);
    expect(promoted.promotedAt).toBeInstanceOf(Date);

    const invitees = await db
      .select()
      .from(meetingInviteesTable)
      .where(and(
        eq(meetingInviteesTable.meetingId, meetingId),
        eq(meetingInviteesTable.attendeeId, added.body.attendeeId),
      ));
    expect(invitees).toHaveLength(1);

    sendEmailMock.mockClear();
    const repeated = await api(
      "POST",
      `/api/meetings/${meetingId}/registrations/${registration.id}`,
      { cookie: adminCookie },
    );
    expect(repeated.status).toBe(200);
    expect(repeated.body).toMatchObject({
      attendeeId: added.body.attendeeId,
      invited: true,
      invitationSendCount: 1,
    });
    expect(sendEmailMock).not.toHaveBeenCalled();

    const oneOffAttempt = await api(
      "POST",
      `/api/meetings/${oneOffMeetingId}/registrations/${registration.id}`,
      { cookie: adminCookie },
    );
    expect(oneOffAttempt.status).toBe(400);
  });
});

describe("agenda authorization", () => {
  const agenda = {
    items: [
      { title: "Welcome & intros", durationMinutes: 10, presenter: "Sarah" },
      { title: "AI roadmap review", durationMinutes: 25, presenter: "Marcus" },
      { title: "Open discussion", durationMinutes: 15 },
    ],
  };

  it("lets an admin replace the full ordered agenda", async () => {
    const res = await api("PUT", `/api/meetings/${meetingId}/agenda`, {
      cookie: adminCookie,
      body: agenda,
    });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body.map((i: { position: number }) => i.position)).toEqual([1, 2, 3]);
    expect(res.body.map((i: { title: string }) => i.title)).toEqual([
      "Welcome & intros",
      "AI roadmap review",
      "Open discussion",
    ]);
  });

  it("persists and returns the agenda in order on read", async () => {
    const res = await api("GET", `/api/meetings/${meetingId}/agenda`, { cookie: adminCookie });
    expect(res.status).toBe(200);
    expect(res.body.map((i: { title: string }) => i.title)).toEqual([
      "Welcome & intros",
      "AI roadmap review",
      "Open discussion",
    ]);
  });

  it("lets an attendee READ the agenda", async () => {
    const res = await api("GET", `/api/meetings/${meetingId}/agenda`, { cookie: attendeeCookie });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
  });

  it("forbids an attendee from WRITING the agenda (403)", async () => {
    const res = await api("PUT", `/api/meetings/${meetingId}/agenda`, {
      cookie: attendeeCookie,
      body: { items: [{ title: "sneaky edit" }] },
    });
    expect(res.status).toBe(403);

    // Confirm the attempt did not mutate the agenda.
    const after = await api("GET", `/api/meetings/${meetingId}/agenda`, { cookie: adminCookie });
    expect(after.body).toHaveLength(3);
  });
});

describe("RSVP confirmation flow", () => {
  it("persists 'attending' and runs the confirmation/.ics path without throwing (no SMTP)", async () => {
    sendEmailMock.mockClear();

    const res = await api("PUT", `/api/meetings/${meetingId}/response`, {
      cookie: attendeeCookie,
      body: { status: "attending" },
    });
    expect(res.status).toBe(200);
    expect(res.body.myResponse).toBe("attending");
    expect(res.body.attendingCount).toBeGreaterThanOrEqual(1);

    // The mailer is invoked fire-and-forget after the response is sent. Wait for
    // it; reaching this point proves the .ics build + email assembly never threw.
    await vi.waitFor(() => expect(sendEmailMock).toHaveBeenCalledTimes(1), { timeout: 5000 });

    const [emailArg] = sendEmailMock.mock.calls[0];
    expect(emailArg.to).toBe(ATTENDEE_EMAIL);
    expect(emailArg.subject).toContain("confirmed");
    const ics = emailArg.attachments?.[0];
    expect(ics?.filename).toBe("meeting.ics");
    expect(ics?.content).toContain("BEGIN:VCALENDAR");
  });

  it("sends nothing when switching to 'not_attending'", async () => {
    sendEmailMock.mockClear();

    const res = await api("PUT", `/api/meetings/${meetingId}/response`, {
      cookie: attendeeCookie,
      body: { status: "not_attending" },
    });
    expect(res.status).toBe(200);
    expect(res.body.myResponse).toBe("not_attending");

    // Give any (incorrect) fire-and-forget send a chance to land, then confirm
    // none happened.
    await new Promise((r) => setTimeout(r, 500));
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe("one-off invitation RSVP flow", () => {
  it("does not create an inherited agenda and rejects agenda writes", async () => {
    const agenda = await api("GET", `/api/meetings/${oneOffMeetingId}/agenda`, { cookie: adminCookie });
    expect(agenda.status).toBe(400);

    const writeAgenda = await api("PUT", `/api/meetings/${oneOffMeetingId}/agenda`, {
      cookie: adminCookie,
      body: { items: [{ title: "Should not be saved" }] },
    });
    expect(writeAgenda.status).toBe(400);
  });

  it("preserves emailed invitees and their RSVPs when they are omitted from a later selection", async () => {
    const selected = await api("PUT", `/api/meetings/${oneOffMeetingId}/invitees`, {
      cookie: adminCookie,
      body: { attendeeIds: [oneOffAttendeeId] },
    });
    expect(selected.status).toBe(200);

    await db
      .update(meetingInviteesTable)
      .set({
        invitationTokenHash: createHash("sha256").update(ONE_OFF_TOKEN).digest("hex"),
        invitationSentAt: new Date(),
        invitationSendCount: 1,
      })
      .where(and(eq(meetingInviteesTable.meetingId, oneOffMeetingId), eq(meetingInviteesTable.attendeeId, oneOffAttendeeId)));

    await db
      .insert(meetingResponsesTable)
      .values({
        meetingId: oneOffMeetingId,
        attendeeId: oneOffAttendeeId,
        status: "attending",
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [meetingResponsesTable.meetingId, meetingResponsesTable.attendeeId],
        set: { status: "attending", updatedAt: new Date() },
      });

    const resaved = await api("PUT", `/api/meetings/${oneOffMeetingId}/invitees`, {
      cookie: adminCookie,
      body: { attendeeIds: [] },
    });
    expect(resaved.status).toBe(200);
    const invitee = resaved.body.find((row: { attendeeId: number }) => row.attendeeId === oneOffAttendeeId);
    expect(invitee).toMatchObject({
      invited: true,
      invitationSendCount: 1,
      responseStatus: "attending",
    });
    expect(invitee.invitationSentAt).toBeTruthy();
  });

  it("lets an admin update RSVP status without sending email", async () => {
    sendEmailMock.mockClear();

    const attending = await api(
      "PUT",
      `/api/meetings/${oneOffMeetingId}/invitees/${oneOffAttendeeId}/response`,
      { cookie: adminCookie, body: { status: "attending" } },
    );
    expect(attending.status).toBe(200);
    expect(attending.body).toMatchObject({
      attendeeId: oneOffAttendeeId,
      responseStatus: "attending",
    });
    expect(sendEmailMock).not.toHaveBeenCalled();

    const noResponse = await api(
      "PUT",
      `/api/meetings/${oneOffMeetingId}/invitees/${oneOffAttendeeId}/response`,
      { cookie: adminCookie, body: { status: "no_response" } },
    );
    expect(noResponse.status).toBe(200);
    expect(noResponse.body.responseStatus).toBe("no_response");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("lets an invitee RSVP with the bearer token without a login session", async () => {
    const before = await api("GET", `/api/one-off-rsvp/${ONE_OFF_TOKEN}`);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ meetingId: oneOffMeetingId, status: "no_response" });

    const response = await api("PUT", `/api/one-off-rsvp/${ONE_OFF_TOKEN}`, {
      body: { status: "attending" },
    });
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("attending");

    const invalid = await api("GET", `/api/one-off-rsvp/${"b".repeat(64)}`);
    expect(invalid.status).toBe(404);
  });

  it("requires an uploaded attachment before sending first-time invitations", async () => {
    const send = await api("POST", `/api/meetings/${oneOffMeetingId}/one-off-invitations/send`, {
      cookie: adminCookie,
    });
    expect(send.status).toBe(400);
    expect(send.body.error).toContain("Upload an invitation file");
  });

  it("sends the custom event email with both attachments and a fresh bearer RSVP link", async () => {
    const configured = await api("PATCH", `/api/meetings/${oneOffMeetingId}`, {
      cookie: adminCookie,
      body: {
        keyInsight: "A focused event",
        notes: "Bring your questions and ideas.",
        invitationBody: "A tailored invitation message.",
        invitationAttachmentPath: "/objects/invitations/sample.pdf",
        invitationAttachmentName: "event-invitation.pdf",
        invitationAttachmentContentType: "application/pdf",
      },
    });
    expect(configured.status).toBe(200);
    await db
      .update(meetingInviteesTable)
      .set({ invitationTokenHash: null, invitationSentAt: null })
      .where(and(eq(meetingInviteesTable.meetingId, oneOffMeetingId), eq(meetingInviteesTable.attendeeId, oneOffAttendeeId)));

    sendEmailMock.mockClear();
    const sent = await api("POST", `/api/meetings/${oneOffMeetingId}/one-off-invitations/send`, {
      cookie: adminCookie,
    });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ sentCount: 1, failures: [] });

    const [email] = sendEmailMock.mock.calls[0] as [{
      html: string;
      attachments: Array<{ filename: string; content: string }>;
    }];
    expect(email.html).toContain("A focused event");
    expect(email.html).toContain("Bring your questions and ideas.");
    expect(email.html).toContain("A tailored invitation message.");
    expect(email.attachments.map((attachment) => attachment.filename)).toEqual(["event-invitation.pdf", "event.ics"]);
    expect(email.attachments[1].content).toContain("BEGIN:VCALENDAR");

    const token = email.html.match(/one-off-rsvp\/([a-f0-9]{64})/i)?.[1];
    expect(token).toBeTruthy();
    const publicInvitation = await api("GET", `/api/one-off-rsvp/${token}`);
    expect(publicInvitation.status).toBe(200);

    sendEmailMock.mockClear();
    const reminded = await api(
      "POST",
      `/api/meetings/${oneOffMeetingId}/one-off-invitations/${oneOffAttendeeId}/resend`,
      { cookie: adminCookie },
    );
    expect(reminded.status).toBe(200);
    const [reminderEmail] = sendEmailMock.mock.calls[0] as [{ html: string }];
    const reminderToken = reminderEmail.html.match(/one-off-rsvp\/([a-f0-9]{64})/i)?.[1];
    expect(reminderToken).toBeTruthy();
    expect(reminderToken).not.toBe(token);

    const originalInvitationAfterReminder = await api("GET", `/api/one-off-rsvp/${token}`);
    expect(originalInvitationAfterReminder.status).toBe(200);
    const reminderInvitation = await api("GET", `/api/one-off-rsvp/${reminderToken}`);
    expect(reminderInvitation.status).toBe(200);
  });
});

describe("one-off nonresponder reminders", () => {
  it("emails only previously sent invitees with no response and safely retries failures", async () => {
    const [meeting] = await db.insert(meetingsTable).values({
      circleId: oneOffCircleId,
      date: "2030-04-15T17:00:00.000Z",
      invitationAttachmentPath: "/objects/invitations/sample.pdf",
      invitationAttachmentName: "event-invitation.pdf",
      invitationAttachmentContentType: "application/pdf",
    }).returning();
    const names = ["No response", "Will attend", "Cannot attend", "Never emailed", "Retry recipient"];
    const recipients = await db.insert(attendeesTable).values(names.map((name, index) => ({
      name,
      email: `nonresponder-${meeting.id}-${index}@example.test`,
      role: "attendee" as const,
      circleId: oneOffCircleId,
    }))).returning();
    const oldToken = "f".repeat(64);
    const oldHash = createHash("sha256").update(oldToken).digest("hex");
    try {
      await db.insert(meetingInviteesTable).values([
        ...recipients.map((attendee, index) => ({
          meetingId: meeting.id,
          attendeeId: attendee.id,
          invitationSentAt: index === 3 ? null : new Date("2026-09-01T10:00:00Z"),
          invitationSendCount: index === 3 ? 0 : 1,
          invitationTokenHash: index === 0 ? oldHash : null,
        })),
        { meetingId: meeting.id, attendeeId }, // A member of another Hub is ineligible even if an old row exists.
      ]);
      await db.insert(meetingResponsesTable).values([
        { meetingId: meeting.id, attendeeId: recipients[1].id, status: "attending" },
        { meetingId: meeting.id, attendeeId: recipients[2].id, status: "not_attending" },
      ]);
      await db.insert(meetingInviteesTable).values({
        meetingId: oneOffMeetingId, attendeeId: recipients[4].id,
        invitationSentAt: new Date("2026-09-01T10:00:00Z"), invitationSendCount: 1,
      });

      const url = `/api/meetings/${meeting.id}/one-off-invitations/remind-nonresponders`;
      expect((await api("POST", url, { cookie: attendeeCookie })).status).toBe(403);
      expect((await api("POST", `/api/meetings/${meetingId}/one-off-invitations/remind-nonresponders`, { cookie: adminCookie })).status).toBe(400);

      sendEmailMock.mockClear();
      sendEmailMock.mockImplementation(async ({ to }: { to: string }) => ({ sent: to !== recipients[4].email }));
      const result = await api("POST", url, { cookie: adminCookie, body: { attendeeIds: [recipients[1].id] } });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        sentCount: 1,
        failures: [expect.objectContaining({ attendeeId: recipients[4].id })],
      });
      expect(sendEmailMock.mock.calls.map(([email]) => email.to).sort()).toEqual(
        [recipients[0].email, recipients[4].email].sort(),
      );
      const reminderHtml = sendEmailMock.mock.calls.find(([email]) => email.to === recipients[0].email)?.[0].html as string;
      const newToken = reminderHtml.match(/one-off-rsvp\/([a-f0-9]{64})/i)?.[1];
      expect(newToken).toBeTruthy();
      expect((await api("GET", `/api/one-off-rsvp/${oldToken}`)).status).toBe(200);
      expect((await api("GET", `/api/one-off-rsvp/${newToken}`)).status).toBe(200);
      const after = await api("GET", `/api/meetings/${meeting.id}/invitees`, { cookie: adminCookie });
      expect(after.body.find((row: { attendeeId: number }) => row.attendeeId === recipients[0].id).invitationSendCount).toBe(2);
      expect(after.body.find((row: { attendeeId: number }) => row.attendeeId === recipients[4].id).invitationSendCount).toBe(1);

      await api("PUT", `/api/one-off-rsvp/${oldToken}`, { body: { status: "attending" } });
      sendEmailMock.mockClear();
      sendEmailMock.mockResolvedValue({ sent: true });
      const retry = await api("POST", url, { cookie: adminCookie });
      expect(retry.body).toMatchObject({ sentCount: 1, failures: [] });
      expect(sendEmailMock.mock.calls.map(([email]) => email.to)).toEqual([recipients[4].email]);
      expect((await api("GET", `/api/one-off-rsvp/${oldToken}`)).body.status).toBe("attending");
      expect((await api("GET", `/api/one-off-rsvp/${newToken}`)).body.status).toBe("attending");

      await db.insert(meetingResponsesTable).values({
        meetingId: meeting.id, attendeeId: recipients[4].id, status: "not_attending",
      });
      sendEmailMock.mockClear();
      expect((await api("POST", url, { cookie: adminCookie })).body).toMatchObject({ sentCount: 0, failures: [] });
      expect(sendEmailMock).not.toHaveBeenCalled();
    } finally {
      sendEmailMock.mockResolvedValue({ sent: true });
      await db.delete(meetingInviteesTable).where(and(
        eq(meetingInviteesTable.meetingId, oneOffMeetingId),
        eq(meetingInviteesTable.attendeeId, recipients[4].id),
      ));
      await db.delete(meetingsTable).where(eq(meetingsTable.id, meeting.id));
      await db.delete(attendeesTable).where(inArray(attendeesTable.id, recipients.map((row) => row.id)));
    }
  });

  it("paces a batch one recipient per request, skips recent sends, and pauses on Graph 429", async () => {
    const [meeting] = await db.insert(meetingsTable).values({
      circleId: oneOffCircleId,
      date: "2030-04-15T17:00:00.000Z",
      invitationAttachmentPath: "/objects/invitations/sample.pdf",
      invitationAttachmentName: "event-invitation.pdf",
      invitationAttachmentContentType: "application/pdf",
    }).returning();
    const recipients = await db.insert(attendeesTable).values(
      ["Old invite A", "Old invite B", "Recently reminded", "Attending", "Never emailed"].map((name, index) => ({
        name, email: `paced-reminder-${meeting.id}-${index}@example.test`,
        role: "attendee" as const, circleId: oneOffCircleId,
      })),
    ).returning();
    try {
      await db.insert(meetingInviteesTable).values(recipients.map((attendee, index) => ({
        meetingId: meeting.id,
        attendeeId: attendee.id,
        invitationSentAt: index === 4 ? null : index === 2 ? new Date() : new Date("2025-01-01T00:00:00Z"),
        invitationSendCount: index === 4 ? 0 : index === 2 ? 2 : 1,
      })));
      await db.insert(meetingResponsesTable).values({
        meetingId: meeting.id, attendeeId: recipients[3].id, status: "attending",
      });
      const base = `/api/meetings/${meeting.id}/one-off-invitations/reminder-batch`;
      expect((await api("POST", base, { cookie: attendeeCookie })).status).toBe(403);
      expect((await api("POST", `${base}/next`, {
        cookie: attendeeCookie, body: { cutoff: new Date().toISOString(), afterAttendeeId: 0 },
      })).status).toBe(403);
      expect((await api("POST", `/api/meetings/${meetingId}/one-off-invitations/reminder-batch`, {
        cookie: adminCookie,
      })).status).toBe(400);

      const started = await api("POST", base, { cookie: adminCookie });
      expect(started.status).toBe(200);
      expect(started.body.eligibleCount).toBe(2);
      const body = { cutoff: started.body.cutoff, afterAttendeeId: 0 };
      sendEmailMock.mockClear();
      sendEmailMock.mockRejectedValueOnce(new GraphRateLimitError(12));
      const throttled = await api("POST", `${base}/next`, { cookie: adminCookie, body });
      expect(throttled.body).toMatchObject({
        sentCount: 0, failures: [], processed: 0, nextCursor: 0, retryAfterSeconds: 12,
      });
      expect((await api("GET", `/api/meetings/${meeting.id}/invitees`, { cookie: adminCookie })).body
        .find((row: { attendeeId: number }) => row.attendeeId === recipients[0].id).invitationSendCount).toBe(1);
      sendEmailMock.mockResolvedValue({ sent: true });
      const first = await api("POST", `${base}/next`, { cookie: adminCookie, body });
      expect(first.body).toMatchObject({ sentCount: 1, failures: [], processed: 1, retryAfterSeconds: null });
      expect([recipients[0].id, recipients[1].id]).toContain(first.body.nextCursor);
      const second = await api("POST", `${base}/next`, {
        cookie: adminCookie, body: { ...body, afterAttendeeId: first.body.nextCursor },
      });
      expect(second.body).toMatchObject({ sentCount: 1, failures: [], processed: 1 });
      const completed = await api("POST", `${base}/next`, {
        cookie: adminCookie, body: { ...body, afterAttendeeId: second.body.nextCursor },
      });
      expect(completed.body).toMatchObject({ sentCount: 0, failures: [], processed: 0, nextCursor: null });
      expect(sendEmailMock.mock.calls.map(([email]) => email.to).sort()).toEqual(
        [recipients[0].email, recipients[0].email, recipients[1].email].sort(),
      );
      sendEmailMock.mockClear();
      // A lost browser response can safely repeat the same cursor: recent success is not mailed twice.
      expect((await api("POST", `${base}/next`, { cookie: adminCookie, body })).body.nextCursor).toBeNull();
      expect(sendEmailMock).not.toHaveBeenCalled();
    } finally {
      sendEmailMock.mockResolvedValue({ sent: true });
      await db.delete(meetingsTable).where(eq(meetingsTable.id, meeting.id));
      await db.delete(attendeesTable).where(inArray(attendeesTable.id, recipients.map((row) => row.id)));
    }
  });
});

describe("paced first invitations", () => {
  for (const [label, circleId] of [["one-off", () => oneOffCircleId], ["recurring", () => CIRCLE_ID]] as const) {
    it(`sends ${label} invitees in short idempotent steps and pauses on Graph 429`, async () => {
      const [meeting] = await db.insert(meetingsTable).values({
        circleId: circleId(),
        date: "2030-05-15T17:00:00.000Z",
        ...(label === "one-off" ? {
          invitationAttachmentPath: "/objects/invitations/sample.pdf",
          invitationAttachmentName: "event-invitation.pdf",
          invitationAttachmentContentType: "application/pdf",
        } : {}),
      }).returning();
      const recipients = await db.insert(attendeesTable).values([0, 1].map((index) => ({
        name: `${label} initial ${index}`,
        email: `paced-initial-${meeting.id}-${index}@example.test`,
        role: "attendee" as const, circleId: circleId(),
      }))).returning();
      try {
        await db.insert(meetingInviteesTable).values(recipients.map((row) => ({
          meetingId: meeting.id, attendeeId: row.id,
        })));
        const path = `/api/meetings/${meeting.id}/invitations/initial-batch`;
        expect((await api("POST", path, { cookie: attendeeCookie })).status).toBe(403);
        expect((await api("POST", path, { cookie: adminCookie })).body).toMatchObject({ eligibleCount: 2 });
        const body = { afterAttendeeId: 0 };
        sendEmailMock.mockClear();
        sendEmailMock.mockRejectedValueOnce(new GraphRateLimitError(8));
        expect((await api("POST", `${path}/next`, { cookie: adminCookie, body })).body).toMatchObject({
          sentCount: 0, failures: [], nextCursor: 0, processed: 0, retryAfterSeconds: 8,
        });
        sendEmailMock.mockResolvedValue({ sent: true });
        const [first, second] = await Promise.all([
          api("POST", `${path}/next`, { cookie: adminCookie, body }),
          api("POST", `${path}/next`, { cookie: adminCookie, body }),
        ]);
        expect([first.body, second.body].map((step) => step.nextCursor).sort()).toEqual(
          recipients.map((row) => row.id).sort(),
        );
        expect(first.body).toMatchObject({ sentCount: 1, processed: 1 });
        expect(second.body).toMatchObject({ sentCount: 1, processed: 1 });
        expect((await api("POST", `${path}/next`, {
          cookie: adminCookie, body: { afterAttendeeId: Math.max(first.body.nextCursor, second.body.nextCursor) },
        })).body.nextCursor).toBeNull();
        expect(sendEmailMock.mock.calls.map(([message]) => message.to)).toEqual([
          recipients[0].email, recipients[0].email, recipients[1].email,
        ]);
        expect((await api("POST", path, { cookie: adminCookie })).body.eligibleCount).toBe(0);
      } finally {
        sendEmailMock.mockResolvedValue({ sent: true });
        await db.delete(meetingsTable).where(eq(meetingsTable.id, meeting.id));
        await db.delete(attendeesTable).where(inArray(attendeesTable.id, recipients.map((row) => row.id)));
      }
    });
  }
});
