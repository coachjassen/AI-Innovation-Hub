import { Router, type IRouter } from "express";
import { eq, count, desc, asc, and, or, ne, lte, gte } from "drizzle-orm";
import {
  db,
  agendaItemsTable,
  attendeesTable,
  meetingInviteesTable,
  meetingsTable,
  goalsTable,
  invitesTable,
  circlesTable,
  surveysTable,
  adminEmailCampaignsTable,
  adminEmailCampaignRecipientsTable,
} from "@workspace/db";
import {
  StartPreMeetingReminderBatchBody,
  StartPreMeetingReminderBatchResponse,
  NextPreMeetingReminderBatchBody,
  NextPreMeetingReminderBatchResponse,
  StartPostMeetingSurveyBatchBody,
  StartPostMeetingSurveyBatchResponse,
  NextPostMeetingSurveyBatchBody,
  NextPostMeetingSurveyBatchResponse,
  SkipUnconfirmedAdminEmailBatchRecipientsBody,
  SkipUnconfirmedAdminEmailBatchRecipientsResponse,
} from "@workspace/api-zod";
import { requireAdmin } from "../middlewares/requireAuth";
import {
  sendEmail,
  buildReminderEmail,
  buildSurveyEmail,
  buildMeetingIcs,
  GraphRateLimitError,
  normalizeHubBrand,
  type AgendaSummaryItem,
} from "../lib/email";
import { getApplicationUrl } from "../lib/magic-link";

const router: IRouter = Router();

async function loadReminderMeetingContext(
  meeting: typeof meetingsTable.$inferSelect | undefined,
  circleName: string,
): Promise<{ agenda: AgendaSummaryItem[]; icsContent: string | null }> {
  if (!meeting) {
    return { agenda: [], icsContent: null };
  }

  const agendaRows = await db
    .select()
    .from(agendaItemsTable)
    .where(eq(agendaItemsTable.meetingId, meeting.id))
    .orderBy(asc(agendaItemsTable.position));

  const agenda: AgendaSummaryItem[] = agendaRows.map((item) => ({
    position: item.position,
    title: item.title,
    durationMinutes: item.durationMinutes,
    presenter: item.presenter,
    description: item.description,
  }));

  const icsContent = await buildMeetingIcs({
    meetingId: meeting.id,
    circleName,
    dateIso: meeting.date,
    durationMinutes: meeting.durationMinutes,
    agenda,
    method: "REQUEST",
  });

  return { agenda, icsContent };
}

type CampaignRecipient = {
  attendeeId: number;
  name: string;
  email: string;
};

async function createOrResumeCampaign(opts: {
  idempotencyKey: string;
  campaignType: "reminder" | "survey";
  circleId: number;
  meetingId: number | null;
  recipients: CampaignRecipient[];
}): Promise<number | null> {
  const campaignKey = opts.idempotencyKey.toLowerCase();
  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(adminEmailCampaignsTable)
      .values({
        campaignKey,
        campaignType: opts.campaignType,
        circleId: opts.circleId,
        meetingId: opts.meetingId,
      })
      .onConflictDoNothing()
      .returning({ id: adminEmailCampaignsTable.id });

    if (inserted) {
      if (opts.recipients.length) {
        await tx.insert(adminEmailCampaignRecipientsTable).values(
          opts.recipients.map((recipient, position) => ({
            campaignId: inserted.id,
            position,
            attendeeId: recipient.attendeeId,
            name: recipient.name,
            email: recipient.email,
          })),
        );
      }
      return inserted.id;
    }

    const [existing] = await tx
      .select({ id: adminEmailCampaignsTable.id })
      .from(adminEmailCampaignsTable)
      .where(eq(adminEmailCampaignsTable.campaignKey, campaignKey));
    if (!existing) throw new Error("Admin email campaign could not be resumed");
    const [campaign] = await tx
      .select({
        campaignType: adminEmailCampaignsTable.campaignType,
        circleId: adminEmailCampaignsTable.circleId,
      })
      .from(adminEmailCampaignsTable)
      .where(eq(adminEmailCampaignsTable.id, existing.id));
    if (
      !campaign
      || campaign.campaignType !== opts.campaignType
      || campaign.circleId !== opts.circleId
    ) return null;
    return existing.id;
  });
}

async function findExistingCampaign(
  idempotencyKey: string,
  campaignType: "reminder" | "survey",
  circleId: number,
): Promise<number | null | undefined> {
  const [campaign] = await db
    .select({
      id: adminEmailCampaignsTable.id,
      campaignType: adminEmailCampaignsTable.campaignType,
      circleId: adminEmailCampaignsTable.circleId,
    })
    .from(adminEmailCampaignsTable)
    .where(eq(adminEmailCampaignsTable.campaignKey, idempotencyKey.toLowerCase()));
  if (!campaign) return undefined;
  if (campaign.campaignType !== campaignType || campaign.circleId !== circleId) return null;
  return campaign.id;
}

async function getCampaignProgress(campaignId: number, retryAfterSeconds: number | null = null) {
  const statuses = await db
    .select({ status: adminEmailCampaignRecipientsTable.status, total: count() })
    .from(adminEmailCampaignRecipientsTable)
    .where(eq(adminEmailCampaignRecipientsTable.campaignId, campaignId))
    .groupBy(adminEmailCampaignRecipientsTable.status);
  const total = statuses.reduce((sum, row) => sum + Number(row.total), 0);
  const countFor = (status: string) => Number(statuses.find((row) => row.status === status)?.total ?? 0);
  const pending = countFor("pending");
  const unconfirmed = countFor("sending") + countFor("unconfirmed");
  const [nextRecipient] = await db
    .select({ position: adminEmailCampaignRecipientsTable.position })
    .from(adminEmailCampaignRecipientsTable)
    .where(and(
      eq(adminEmailCampaignRecipientsTable.campaignId, campaignId),
      eq(adminEmailCampaignRecipientsTable.status, "pending"),
    ))
    .orderBy(asc(adminEmailCampaignRecipientsTable.position))
    .limit(1);

  return {
    campaignId,
    total,
    sent: countFor("sent"),
    suppressed: countFor("suppressed"),
    failed: countFor("failed"),
    skipped: countFor("skipped"),
    unconfirmed,
    cursor: nextRecipient?.position ?? total,
    complete: pending === 0 && unconfirmed === 0,
    retryAfterSeconds,
  };
}

async function processCampaignRecipient(
  campaignId: number,
  cursor: number,
  campaignType: "reminder" | "survey",
  applicationUrl?: string,
): Promise<void> {
  // Claim in a short transaction, then commit before making the provider call.
  // The campaign lock prevents two next requests claiming different recipients
  // while a previous delivery is unresolved.
  const recipient = await db.transaction(async (tx) => {
    const [campaign] = await tx
      .select()
      .from(adminEmailCampaignsTable)
      .where(eq(adminEmailCampaignsTable.id, campaignId))
      .for("update");
    if (!campaign || campaign.campaignType !== campaignType) {
      throw new Error("Email campaign not found");
    }

    const [inFlight] = await tx
      .select({ id: adminEmailCampaignRecipientsTable.id })
      .from(adminEmailCampaignRecipientsTable)
      .where(and(
        eq(adminEmailCampaignRecipientsTable.campaignId, campaignId),
        eq(adminEmailCampaignRecipientsTable.status, "sending"),
      ))
      .limit(1);
    if (inFlight) return null;

    const [recipient] = await tx
      .select()
      .from(adminEmailCampaignRecipientsTable)
      .where(and(
        eq(adminEmailCampaignRecipientsTable.campaignId, campaignId),
        eq(adminEmailCampaignRecipientsTable.status, "pending"),
      ))
      .orderBy(asc(adminEmailCampaignRecipientsTable.position))
      .limit(1);
    if (!recipient || recipient.position !== cursor) return null;
    const [claimed] = await tx
      .update(adminEmailCampaignRecipientsTable)
      .set({ status: "sending", updatedAt: new Date() })
      .where(and(
        eq(adminEmailCampaignRecipientsTable.id, recipient.id),
        eq(adminEmailCampaignRecipientsTable.status, "pending"),
      ))
      .returning();
    return claimed ?? null;
  });
  if (!recipient) return;

  const [campaign] = await db
    .select()
    .from(adminEmailCampaignsTable)
    .where(eq(adminEmailCampaignsTable.id, campaignId));
  if (!campaign) throw new Error("Email campaign not found");
  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, campaign.circleId));
  if (!circle) throw new Error("Circle not found");

  let delivery;
  try {
    if (campaignType === "reminder") {
      const [meeting] = campaign.meetingId
        ? await db.select().from(meetingsTable).where(eq(meetingsTable.id, campaign.meetingId))
        : [];
      const { agenda, icsContent } = await loadReminderMeetingContext(meeting, circle.name);
      const openGoals = await db
        .select()
        .from(goalsTable)
        .where(eq(goalsTable.attendeeId, recipient.attendeeId));
      const html = buildReminderEmail(
        recipient.name,
        circle.name,
        meeting?.date ?? "TBD",
        openGoals.filter((goal) => goal.status !== "Completed").map((goal) => ({
          timeframe: goal.timeframe,
          status: goal.status,
          comments: goal.comments,
        })),
        {
          appUrl: applicationUrl,
          agenda,
          hasCalendarInvite: Boolean(icsContent),
          durationMinutes: meeting?.durationMinutes ?? null,
          brand: normalizeHubBrand(circle.brand),
        },
      );
      delivery = await sendEmail({
        to: recipient.email,
        subject: `Upcoming ${circle.name} Meeting Reminder`,
        html,
        attachments: icsContent
          ? [{ filename: "meeting.ics", content: icsContent, contentType: "text/calendar; method=REQUEST" }]
          : undefined,
      });
    } else {
      if (!applicationUrl || !campaign.meetingId) throw new Error("Survey email is not configured");
      const [survey] = await db
        .select()
        .from(surveysTable)
        .where(eq(surveysTable.meetingId, campaign.meetingId));
      if (!survey) throw new Error("Survey not found");
      const html = buildSurveyEmail(
        recipient.name,
        circle.name,
        `${applicationUrl}/survey/${survey.id}`,
        survey.questions as string[],
        normalizeHubBrand(circle.brand),
      );
      delivery = await sendEmail({
        to: recipient.email,
        subject: `${circle.name} — Post-Meeting Feedback`,
        html,
      });
    }
  } catch (error) {
    if (error instanceof GraphRateLimitError) {
      // Graph explicitly rejected the send, so this recipient is safe to retry.
      await db
        .update(adminEmailCampaignRecipientsTable)
        .set({ status: "pending", updatedAt: new Date() })
        .where(and(
          eq(adminEmailCampaignRecipientsTable.id, recipient.id),
          eq(adminEmailCampaignRecipientsTable.status, "sending"),
        ));
      throw error;
    }

    // An arbitrary transport failure does not tell us whether the provider
    // accepted the mail. Preserve a durable no-retry receipt.
    await db
      .update(adminEmailCampaignRecipientsTable)
      .set({ status: "unconfirmed", updatedAt: new Date() })
      .where(and(
        eq(adminEmailCampaignRecipientsTable.id, recipient.id),
        eq(adminEmailCampaignRecipientsTable.status, "sending"),
      ));
    return;
  }

  // If persisting this receipt fails after provider acceptance, the row remains
  // "sending" and is surfaced as unconfirmed instead of being automatically resent.
  await db
    .update(adminEmailCampaignRecipientsTable)
    .set({ status: delivery.sent ? "sent" : "suppressed", updatedAt: new Date() })
    .where(and(
      eq(adminEmailCampaignRecipientsTable.id, recipient.id),
      eq(adminEmailCampaignRecipientsTable.status, "sending"),
    ));
}

async function nextCampaignProgress(
  campaignId: number,
  cursor: number,
  campaignType: "reminder" | "survey",
  applicationUrl?: string,
) {
  let retryAfterSeconds: number | null = null;
  try {
    await processCampaignRecipient(campaignId, cursor, campaignType, applicationUrl);
  } catch (error) {
    if (!(error instanceof GraphRateLimitError)) throw error;
    retryAfterSeconds = error.retryAfterSeconds;
  }
  return getCampaignProgress(campaignId, retryAfterSeconds);
}

router.get("/admin/dashboard", requireAdmin, async (req, res): Promise<void> => {
  const qCircleId = Array.isArray(req.query.circleId) ? req.query.circleId[0] : req.query.circleId;
  const circleId = qCircleId !== undefined ? parseInt(String(qCircleId), 10) : NaN;
  const hasCircle = !isNaN(circleId);

  const [attendeeCnt] = await db
    .select({ cnt: count() })
    .from(attendeesTable)
    .where(hasCircle ? eq(attendeesTable.circleId, circleId) : undefined);
  const [meetingCnt] = await db
    .select({ cnt: count() })
    .from(meetingsTable)
    .where(hasCircle ? eq(meetingsTable.circleId, circleId) : undefined);
  const [goalCnt] = await db
    .select({ cnt: count() })
    .from(goalsTable)
    .leftJoin(attendeesTable, eq(goalsTable.attendeeId, attendeesTable.id))
    .where(hasCircle ? eq(attendeesTable.circleId, circleId) : undefined);
  const [pendingInviteCnt] = await db
    .select({ cnt: count() })
    .from(invitesTable)
    .where(
      hasCircle
        ? and(eq(invitesTable.status, "pending"), eq(invitesTable.circleId, circleId))
        : eq(invitesTable.status, "pending"),
    );

  const goalsByStatusRows = await db
    .select({ status: goalsTable.status, cnt: count() })
    .from(goalsTable)
    .leftJoin(attendeesTable, eq(goalsTable.attendeeId, attendeesTable.id))
    .where(hasCircle ? eq(attendeesTable.circleId, circleId) : undefined)
    .groupBy(goalsTable.status);

  const goalsByStatus = { new: 0, inProgress: 0, completed: 0, notStarted: 0 };
  for (const r of goalsByStatusRows) {
    const n = Number(r.cnt);
    if (r.status === "New") goalsByStatus.new += n;
    else if (r.status === "In Progress") goalsByStatus.inProgress += n;
    else if (r.status === "Completed") goalsByStatus.completed += n;
    else if (r.status === "Not Started") goalsByStatus.notStarted += n;
  }

  // Recent activity: last 10 goal updates
  const recentGoals = await db
    .select({
      id: goalsTable.id,
      updatedAt: goalsTable.updatedAt,
      status: goalsTable.status,
      timeframe: goalsTable.timeframe,
      attendeeName: attendeesTable.name,
    })
    .from(goalsTable)
    .leftJoin(attendeesTable, eq(goalsTable.attendeeId, attendeesTable.id))
    .where(hasCircle ? eq(attendeesTable.circleId, circleId) : undefined)
    .orderBy(desc(goalsTable.updatedAt))
    .limit(10);

  const recentActivity = recentGoals.map(g => ({
    type: "goal_update",
    description: `Goal "${g.timeframe}" updated to ${g.status}`,
    createdAt: g.updatedAt.toISOString(),
    attendeeName: g.attendeeName ?? null,
  }));

  res.json({
    totalAttendees: Number(attendeeCnt?.cnt ?? 0),
    totalMeetings: Number(meetingCnt?.cnt ?? 0),
    totalGoals: Number(goalCnt?.cnt ?? 0),
    goalsByStatus,
    pendingInvites: Number(pendingInviteCnt?.cnt ?? 0),
    recentActivity,
  });
});

router.post("/admin/send-reminder", requireAdmin, async (req, res): Promise<void> => {
  const { circleId } = req.body as { circleId?: number };
  if (!circleId) { res.status(400).json({ error: "circleId is required" }); return; }

  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, circleId));
  if (!circle) { res.status(404).json({ error: "Circle not found" }); return; }

  const attendees = await db
    .select()
    .from(attendeesTable)
    .where(and(eq(attendeesTable.circleId, circleId), ne(attendeesTable.role, "admin")));

  // Get next upcoming meeting
  const [nextMeeting] = await db
    .select()
    .from(meetingsTable)
    .where(and(eq(meetingsTable.circleId, circleId), gte(meetingsTable.date, new Date().toISOString())))
    .orderBy(asc(meetingsTable.date))
    .limit(1);

  const applicationUrl = getApplicationUrl(req);
  const { agenda, icsContent } = await loadReminderMeetingContext(nextMeeting, circle.name);
  const attachments = icsContent
    ? [{ filename: "meeting.ics", content: icsContent, contentType: "text/calendar; method=REQUEST" }]
    : undefined;

  let sent = 0;
  let suppressed = 0;
  let failed = 0;
  for (const attendee of attendees) {
    const openGoals = await db
      .select()
      .from(goalsTable)
      .where(eq(goalsTable.attendeeId, attendee.id));

    const html = buildReminderEmail(
      attendee.name,
      circle.name,
      nextMeeting?.date ?? "TBD",
      openGoals.filter(g => g.status !== "Completed").map(g => ({
        timeframe: g.timeframe,
        status: g.status,
        comments: g.comments,
      })),
      {
        appUrl: applicationUrl,
        agenda,
        hasCalendarInvite: Boolean(icsContent),
        durationMinutes: nextMeeting?.durationMinutes ?? null,
        brand: normalizeHubBrand(circle.brand),
      },
    );

    try {
      const delivery = await sendEmail({
        to: attendee.email,
        subject: `Upcoming ${circle.name} Meeting Reminder`,
        html,
        attachments,
      });
      if (delivery.sent) sent += 1;
      else suppressed += 1;
    } catch {
      failed += 1;
    }
  }

  res.json({
    message: `Reminder processed for ${attendees.length} attendees`,
    sent,
    suppressed,
    failed,
  });
});

router.post("/admin/send-survey", requireAdmin, async (req, res): Promise<void> => {
  const { circleId, meetingId } = req.body as { circleId?: number; meetingId?: number };
  if (!circleId) { res.status(400).json({ error: "circleId is required" }); return; }

  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, circleId));
  if (!circle) { res.status(404).json({ error: "Circle not found" }); return; }

  const defaultQuestions = [
    "How would you rate today's session overall? (1-5)",
    "What was the most valuable topic discussed?",
    "What would you like to explore in the next session?",
    "Any other feedback or suggestions?",
  ];

  const [meeting] = meetingId
    ? await db
      .select()
      .from(meetingsTable)
      .where(and(eq(meetingsTable.id, meetingId), eq(meetingsTable.circleId, circleId)))
    : await db
      .select()
      .from(meetingsTable)
      .where(and(eq(meetingsTable.circleId, circleId), lte(meetingsTable.date, new Date().toISOString())))
      .orderBy(desc(meetingsTable.date))
      .limit(1);
  if (!meeting) {
    res.status(400).json({ error: "Select a completed meeting before sending a survey" });
    return;
  }

  let [survey] = await db.select().from(surveysTable).where(eq(surveysTable.meetingId, meeting.id));
  if (!survey) {
    [survey] = await db
      .insert(surveysTable)
      .values({ meetingId: meeting.id, type: "post_meeting", questions: defaultQuestions })
      .returning();
  }

  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) {
    res.status(503).json({ error: "Survey email is not configured with a public application URL" });
    return;
  }

  const attendees = await db
    .select({ name: attendeesTable.name, email: attendeesTable.email })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .where(and(eq(meetingInviteesTable.meetingId, meeting.id), ne(attendeesTable.role, "admin")));
  const questions = survey.questions as string[];
  const surveyLink = `${applicationUrl}/survey/${survey.id}`;

  let sent = 0;
  let suppressed = 0;
  let failed = 0;
  for (const attendee of attendees) {
    const html = buildSurveyEmail(attendee.name, circle.name, surveyLink, questions, normalizeHubBrand(circle.brand));
    try {
      const delivery = await sendEmail({ to: attendee.email, subject: `${circle.name} — Post-Meeting Feedback`, html });
      if (delivery.sent) sent += 1;
      else suppressed += 1;
    } catch {
      failed += 1;
    }
  }

  res.json({
    message: `Survey processed for ${attendees.length} attendees`,
    sent,
    suppressed,
    failed,
  });
});

router.post("/admin/send-reminder/batch", requireAdmin, async (req, res): Promise<void> => {
  const parsed = StartPreMeetingReminderBatchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { circleId } = parsed.data;
  const existingCampaignId = await findExistingCampaign(
    parsed.data.idempotencyKey,
    "reminder",
    circleId,
  );
  if (existingCampaignId === null) {
    res.status(409).json({ error: "This idempotency key belongs to a different email campaign" });
    return;
  }
  if (existingCampaignId !== undefined) {
    res.json(StartPreMeetingReminderBatchResponse.parse(await getCampaignProgress(existingCampaignId)));
    return;
  }
  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, circleId));
  if (!circle) {
    res.status(404).json({ error: "Circle not found" });
    return;
  }
  const [meeting] = await db
    .select()
    .from(meetingsTable)
    .where(and(eq(meetingsTable.circleId, circleId), gte(meetingsTable.date, new Date().toISOString())))
    .orderBy(asc(meetingsTable.date))
    .limit(1);
  const recipients = await db
    .select({ attendeeId: attendeesTable.id, name: attendeesTable.name, email: attendeesTable.email })
    .from(attendeesTable)
    .where(and(eq(attendeesTable.circleId, circleId), ne(attendeesTable.role, "admin")))
    .orderBy(asc(attendeesTable.id));
  const campaignId = await createOrResumeCampaign({
    idempotencyKey: parsed.data.idempotencyKey,
    campaignType: "reminder",
    circleId,
    meetingId: meeting?.id ?? null,
    recipients,
  });
  if (!campaignId) {
    res.status(409).json({ error: "This idempotency key belongs to a different email campaign" });
    return;
  }
  res.json(StartPreMeetingReminderBatchResponse.parse(await getCampaignProgress(campaignId)));
});

router.post("/admin/send-reminder/batch/next", requireAdmin, async (req, res): Promise<void> => {
  const parsed = NextPreMeetingReminderBatchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const applicationUrl = getApplicationUrl(req) ?? undefined;
  const progress = await nextCampaignProgress(
    parsed.data.campaignId,
    parsed.data.cursor,
    "reminder",
    applicationUrl,
  );
  res.json(NextPreMeetingReminderBatchResponse.parse(progress));
});

router.post("/admin/send-survey/batch", requireAdmin, async (req, res): Promise<void> => {
  const parsed = StartPostMeetingSurveyBatchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { circleId, meetingId } = parsed.data;
  const existingCampaignId = await findExistingCampaign(
    parsed.data.idempotencyKey,
    "survey",
    circleId,
  );
  if (existingCampaignId === null) {
    res.status(409).json({ error: "This idempotency key belongs to a different email campaign" });
    return;
  }
  if (existingCampaignId !== undefined) {
    res.json(StartPostMeetingSurveyBatchResponse.parse(await getCampaignProgress(existingCampaignId)));
    return;
  }
  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, circleId));
  if (!circle) {
    res.status(404).json({ error: "Circle not found" });
    return;
  }

  const [meeting] = meetingId
    ? await db
      .select()
      .from(meetingsTable)
      .where(and(eq(meetingsTable.id, meetingId), eq(meetingsTable.circleId, circleId)))
    : await db
      .select()
      .from(meetingsTable)
      .where(and(eq(meetingsTable.circleId, circleId), lte(meetingsTable.date, new Date().toISOString())))
      .orderBy(desc(meetingsTable.date))
      .limit(1);
  if (!meeting) {
    res.status(400).json({ error: "Select a completed meeting before sending a survey" });
    return;
  }
  const [survey] = await db.select().from(surveysTable).where(eq(surveysTable.meetingId, meeting.id));
  if (!survey) {
    const [createdSurvey] = await db
      .insert(surveysTable)
      .values({
        meetingId: meeting.id,
        type: "post_meeting",
        questions: [
          "How would you rate today's session overall? (1-5)",
          "What was the most valuable topic discussed?",
          "What would you like to explore in the next session?",
          "Any other feedback or suggestions?",
        ],
      })
      .returning({ id: surveysTable.id });
    if (!createdSurvey) {
      res.status(500).json({ error: "Survey could not be created" });
      return;
    }
  }

  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) {
    res.status(503).json({ error: "Survey email is not configured with a public application URL" });
    return;
  }
  const recipients = await db
    .select({ attendeeId: attendeesTable.id, name: attendeesTable.name, email: attendeesTable.email })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .where(and(eq(meetingInviteesTable.meetingId, meeting.id), ne(attendeesTable.role, "admin")))
    .orderBy(asc(attendeesTable.id));
  const campaignId = await createOrResumeCampaign({
    idempotencyKey: parsed.data.idempotencyKey,
    campaignType: "survey",
    circleId,
    meetingId: meeting.id,
    recipients,
  });
  if (!campaignId) {
    res.status(409).json({ error: "This idempotency key belongs to a different email campaign" });
    return;
  }
  res.json(StartPostMeetingSurveyBatchResponse.parse(await getCampaignProgress(campaignId)));
});

router.post("/admin/send-survey/batch/next", requireAdmin, async (req, res): Promise<void> => {
  const parsed = NextPostMeetingSurveyBatchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) {
    res.status(503).json({ error: "Survey email is not configured with a public application URL" });
    return;
  }
  const progress = await nextCampaignProgress(
    parsed.data.campaignId,
    parsed.data.cursor,
    "survey",
    applicationUrl,
  );
  res.json(NextPostMeetingSurveyBatchResponse.parse(progress));
});

router.post("/admin/email-batches/skip-unconfirmed", requireAdmin, async (req, res): Promise<void> => {
  const parsed = SkipUnconfirmedAdminEmailBatchRecipientsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const [campaign] = await db
    .select({ id: adminEmailCampaignsTable.id })
    .from(adminEmailCampaignsTable)
    .where(eq(adminEmailCampaignsTable.id, parsed.data.campaignId));
  if (!campaign) {
    res.status(404).json({ error: "Email campaign not found" });
    return;
  }

  await db
    .update(adminEmailCampaignRecipientsTable)
    .set({ status: "skipped", updatedAt: new Date() })
    .where(and(
      eq(adminEmailCampaignRecipientsTable.campaignId, campaign.id),
      or(
        eq(adminEmailCampaignRecipientsTable.status, "sending"),
        eq(adminEmailCampaignRecipientsTable.status, "unconfirmed"),
      ),
    ));
  res.json(
    SkipUnconfirmedAdminEmailBatchRecipientsResponse.parse(
      await getCampaignProgress(campaign.id),
    ),
  );
});

export default router;
