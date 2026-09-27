import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  db,
  adminEmailCampaignsTable,
  adminEmailCampaignRecipientsTable,
  attendeesTable,
  circlesTable,
  magicTokensTable,
  meetingInviteesTable,
  meetingsTable,
  surveysTable,
} from "@workspace/db";

vi.mock("../lib/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/email")>();
  return { ...actual, sendEmail: vi.fn(async () => ({ sent: true as const })) };
});

import app from "../app";
import { sendEmail, GraphRateLimitError } from "../lib/email";

const sendEmailMock = sendEmail as unknown as Mock;
const testEmail = `admin-email-batch-${process.pid}@example.test`;

let server: Server;
let baseUrl: string;
let adminCookie: string;
let circleId: number;
let attendeeIds: number[] = [];
let meetingIds: number[] = [];

interface ApiResult {
  status: number;
  body: any;
  setCookie: string | null;
}

async function api(
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { "X-Forwarded-Proto": "https" };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    setCookie: response.headers.get("set-cookie")?.split(";")[0] ?? null,
  };
}

async function login(email: string): Promise<string> {
  sendEmailMock.mockClear();
  const request = await api("POST", "/api/auth/request-link", { body: { email } });
  expect(request.status).toBe(200);
  const html = sendEmailMock.mock.calls.at(-1)?.[0]?.html as string;
  const href = html.match(/href="([^"]+)"/)?.[1];
  expect(href).toBeTruthy();
  const token = new URL(href as string).searchParams.get("token");
  const verified = await api("POST", "/api/auth/verify", { body: { token } });
  expect(verified.status).toBe(200);
  expect(verified.setCookie).toBeTruthy();
  return verified.setCookie as string;
}

beforeAll(async () => {
  process.env.SMTP_HOST = "smtp.test";
  process.env.SMTP_USER = "test-user";
  process.env.SMTP_PASS = "test-password";
  process.env.SMTP_FROM = "hubs@example.test";
  process.env.APP_URL = "https://hubs.example.test";

  const [circle] = await db
    .insert(circlesTable)
    .values({ name: `Admin email batch ${process.pid}`, cadence: "monthly", status: "active" })
    .returning({ id: circlesTable.id });
  circleId = circle.id;
  const recipients = await db
    .insert(attendeesTable)
    .values([
      { name: "Batch administrator", email: testEmail, role: "admin", circleId },
      { name: "Reminder recipient one", email: `batch-one-${process.pid}@example.test`, role: "attendee", circleId },
      { name: "Reminder recipient two", email: `batch-two-${process.pid}@example.test`, role: "attendee", circleId },
    ])
    .returning({ id: attendeesTable.id });
  attendeeIds = recipients.map(({ id }) => id);

  const [reminderMeeting] = await db
    .insert(meetingsTable)
    .values({ circleId, date: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() })
    .returning({ id: meetingsTable.id });
  const [surveyMeeting] = await db
    .insert(meetingsTable)
    .values({ circleId, date: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString() })
    .returning({ id: meetingsTable.id });
  meetingIds = [reminderMeeting.id, surveyMeeting.id];

  await db.insert(meetingInviteesTable).values(attendeeIds.slice(1).map((attendeeId) => ({
    meetingId: surveyMeeting.id,
    attendeeId,
  })));

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  adminCookie = await login(testEmail);
});

afterAll(async () => {
  if (circleId) {
    await db.delete(adminEmailCampaignsTable).where(eq(adminEmailCampaignsTable.circleId, circleId));
  }
  if (meetingIds.length) {
    await db.delete(surveysTable).where(inArray(surveysTable.meetingId, meetingIds));
    await db.delete(meetingInviteesTable).where(inArray(meetingInviteesTable.meetingId, meetingIds));
    await db.delete(meetingsTable).where(inArray(meetingsTable.id, meetingIds));
  }
  if (attendeeIds.length) {
    await db.delete(magicTokensTable).where(inArray(magicTokensTable.attendeeId, attendeeIds));
    await db.delete(attendeesTable).where(inArray(attendeesTable.id, attendeeIds));
  }
  if (circleId) await db.delete(circlesTable).where(eq(circlesTable.id, circleId));
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

describe("administrator email batches", () => {
  it("pauses reminders on Graph 429 and deduplicates accepted recipients after replay or resume", async () => {
    const startPath = "/api/admin/send-reminder/batch";
    const nextPath = `${startPath}/next`;
    const idempotencyKey = randomUUID();
    const started = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ total: 2, sent: 0, cursor: 0, complete: false });

    const wrongCampaignType = await api("POST", "/api/admin/send-survey/batch", {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(wrongCampaignType.status).toBe(409);

    sendEmailMock.mockClear();
    sendEmailMock.mockRejectedValueOnce(new GraphRateLimitError(12));
    const throttled = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: started.body.cursor },
    });
    expect(throttled.body).toMatchObject({
      sent: 0, failed: 0, cursor: 0, complete: false, retryAfterSeconds: 12,
    });

    sendEmailMock.mockResolvedValue({ sent: true });
    const accepted = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(accepted.body).toMatchObject({ sent: 1, cursor: 1, complete: false, retryAfterSeconds: null });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);

    const resumed = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(resumed.body).toMatchObject({ campaignId: started.body.campaignId, cursor: 1, sent: 1 });
    const replayed = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(replayed.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);

    const completed = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 1 },
    });
    expect(completed.body).toMatchObject({ sent: 2, cursor: 2, complete: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(3);

    const secondCampaignKey = randomUUID();
    const secondCampaign = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey: secondCampaignKey },
    });
    expect(secondCampaign.body).toMatchObject({ total: 2, sent: 0, cursor: 0, complete: false });
    expect(secondCampaign.body.campaignId).not.toBe(started.body.campaignId);
    const secondCampaignFirst = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 0 },
    });
    expect(secondCampaignFirst.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
    const secondCampaignReplay = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 0 },
    });
    expect(secondCampaignReplay.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
    const secondCampaignComplete = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 1 },
    });
    expect(secondCampaignComplete.body).toMatchObject({ sent: 2, cursor: 2, complete: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(5);
  });

  it("resumes the same survey campaign after the selected meeting changes", async () => {
    const startPath = "/api/admin/send-survey/batch";
    const nextPath = `${startPath}/next`;
    const idempotencyKey = randomUUID();
    const started = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ total: 2, sent: 0, cursor: 0 });

    const originalMeetingDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    await db.update(meetingsTable)
      .set({ date: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString() })
      .where(eq(meetingsTable.id, meetingIds[1]));
    const resumedAfterMeetingChanged = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(resumedAfterMeetingChanged.status).toBe(200);
    expect(resumedAfterMeetingChanged.body.campaignId).toBe(started.body.campaignId);
    await db.update(meetingsTable)
      .set({ date: originalMeetingDate })
      .where(eq(meetingsTable.id, meetingIds[1]));

    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue({ sent: true });
    const first = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(first.body).toMatchObject({ sent: 1, cursor: 1 });

    const replay = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(replay.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);

    const final = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 1 },
    });
    expect(final.body).toMatchObject({ sent: 2, cursor: 2, complete: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);

    const secondCampaignKey = randomUUID();
    const secondCampaign = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey: secondCampaignKey },
    });
    expect(secondCampaign.body).toMatchObject({ total: 2, sent: 0, cursor: 0, complete: false });
    expect(secondCampaign.body.campaignId).not.toBe(started.body.campaignId);
    const secondFirst = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 0 },
    });
    expect(secondFirst.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(3);
    const secondReplay = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 0 },
    });
    expect(secondReplay.body).toMatchObject({ sent: 1, cursor: 1 });
    expect(sendEmailMock).toHaveBeenCalledTimes(3);
    const secondComplete = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: secondCampaign.body.campaignId, cursor: 1 },
    });
    expect(secondComplete.body).toMatchObject({ sent: 2, cursor: 2, complete: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
  });

  it("surfaces a stale sending claim as unconfirmed and never retries it", async () => {
    const idempotencyKey = randomUUID();
    const startPath = "/api/admin/send-reminder/batch";
    const nextPath = `${startPath}/next`;
    const started = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    const [recipient] = await db
      .select({ id: adminEmailCampaignRecipientsTable.id })
      .from(adminEmailCampaignRecipientsTable)
      .where(eq(adminEmailCampaignRecipientsTable.campaignId, started.body.campaignId))
      .orderBy(adminEmailCampaignRecipientsTable.position);
    await db.update(adminEmailCampaignRecipientsTable)
      .set({ status: "sending" })
      .where(eq(adminEmailCampaignRecipientsTable.id, recipient.id));

    sendEmailMock.mockClear();
    const resumed = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    expect(resumed.body).toMatchObject({ unconfirmed: 1, sent: 0, complete: false });
    const replay = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: resumed.body.cursor },
    });
    expect(replay.body).toMatchObject({ unconfirmed: 1, sent: 0, complete: false });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("marks an ambiguous mailer error unconfirmed and skips it on replay", async () => {
    const idempotencyKey = randomUUID();
    const startPath = "/api/admin/send-reminder/batch";
    const nextPath = `${startPath}/next`;
    const started = await api("POST", startPath, {
      cookie: adminCookie,
      body: { circleId, idempotencyKey },
    });
    sendEmailMock.mockClear();
    sendEmailMock.mockRejectedValueOnce(new Error("connection reset after request"));

    const uncertain = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(uncertain.body).toMatchObject({ unconfirmed: 1, sent: 0, complete: false });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);

    const replay = await api("POST", nextPath, {
      cookie: adminCookie,
      body: { campaignId: started.body.campaignId, cursor: 0 },
    });
    expect(replay.body).toMatchObject({ unconfirmed: 1, sent: 0 });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("skips one unconfirmed recipient and continues pending recipients in the same campaign", async () => {
    const [thirdRecipient] = await db
      .insert(attendeesTable)
      .values({
        name: "Reminder recipient three",
        email: `batch-three-${process.pid}@example.test`,
        role: "attendee",
        circleId,
      })
      .returning({ id: attendeesTable.id, email: attendeesTable.email });
    const startPath = "/api/admin/send-reminder/batch";
    const nextPath = `${startPath}/next`;
    const skipPath = "/api/admin/email-batches/skip-unconfirmed";
    const idempotencyKey = randomUUID();

    try {
      const started = await api("POST", startPath, {
        cookie: adminCookie,
        body: { circleId, idempotencyKey },
      });
      expect(started.body.total).toBe(3);
      sendEmailMock.mockClear();
      sendEmailMock.mockResolvedValue({ sent: true });

      const recipientOneSent = await api("POST", nextPath, {
        cookie: adminCookie,
        body: { campaignId: started.body.campaignId, cursor: 0 },
      });
      expect(recipientOneSent.body).toMatchObject({ sent: 1, unconfirmed: 0, cursor: 1 });

      sendEmailMock.mockRejectedValueOnce(new Error("connection reset after request"));
      const recipientTwoUnconfirmed = await api("POST", nextPath, {
        cookie: adminCookie,
        body: { campaignId: started.body.campaignId, cursor: 1 },
      });
      expect(recipientTwoUnconfirmed.body).toMatchObject({
        sent: 1, unconfirmed: 1, skipped: 0, cursor: 2, complete: false,
      });

      const skipped = await api("POST", skipPath, {
        cookie: adminCookie,
        body: { campaignId: started.body.campaignId },
      });
      expect(skipped.body).toMatchObject({
        sent: 1, unconfirmed: 0, skipped: 1, cursor: 2, complete: false,
      });

      const recipientThreeSent = await api("POST", nextPath, {
        cookie: adminCookie,
        body: { campaignId: started.body.campaignId, cursor: 2 },
      });
      expect(recipientThreeSent.body).toMatchObject({
        sent: 2, unconfirmed: 0, skipped: 1, cursor: 3, complete: true,
      });
      expect(sendEmailMock).toHaveBeenCalledTimes(3);
      const deliveredEmails = sendEmailMock.mock.calls.map(([options]) => options.to);
      expect(deliveredEmails).toEqual([
        `batch-one-${process.pid}@example.test`,
        `batch-two-${process.pid}@example.test`,
        thirdRecipient.email,
      ]);
    } finally {
      await db.delete(attendeesTable).where(eq(attendeesTable.id, thirdRecipient.id));
    }
  });

  it("requires administrator authentication on batch endpoints", async () => {
    const response = await api("POST", "/api/admin/send-reminder/batch", { body: { circleId } });
    expect(response.status).toBe(401);
  });
});