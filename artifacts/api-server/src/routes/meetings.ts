import { Router, type IRouter } from "express";
import { createHash, randomBytes } from "node:crypto";
import { eq, desc, asc, and, inArray, ne, lte, lt, gt, isNull, isNotNull, like, or, sql } from "drizzle-orm";
import {
  SetMeetingAgendaBody,
  SetMeetingInviteesBody,
  SetMeetingInviteeResponseBody,
  SendNextOneOffReminderBody,
  SendNextInitialInvitationBody,
} from "@workspace/api-zod";
import {
  db,
  meetingsTable,
  attendeesTable,
  hubRegistrationsTable,
  meetingInviteesTable,
  meetingResponsesTable,
  agendaItemsTable,
  circlesTable,
} from "@workspace/db";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth";
import {
  sendEmail,
  buildMeetingIcs,
  buildRsvpConfirmationEmail,
  buildMeetingInvitationEmail,
  buildOneOffInvitationEmail,
  GraphRateLimitError,
  normalizeHubBrand,
  type AgendaSummaryItem,
} from "../lib/email";
import { getApplicationUrl } from "../lib/magic-link";
import { logger } from "../lib/logger";
import { ObjectStorageService } from "../lib/objectStorage";
import "../lib/session";

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

function serializeMeeting(m: typeof meetingsTable.$inferSelect) {
  return {
    id: m.id,
    circleId: m.circleId,
    date: m.date,
    durationMinutes: m.durationMinutes,
    notes: m.notes,
    slidesPath: m.slidesPath,
    keyInsight: m.keyInsight,
    invitationBody: m.invitationBody,
    invitationAttachmentPath: m.invitationAttachmentPath,
    invitationAttachmentName: m.invitationAttachmentName,
    invitationAttachmentContentType: m.invitationAttachmentContentType,
    createdAt: m.createdAt.toISOString(),
  };
}

function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function createInvitationToken(): string {
  return randomBytes(32).toString("hex");
}

function matchesInvitationHash(tokenHash: string) {
  return or(
    eq(meetingInviteesTable.invitationTokenHash, tokenHash),
    like(meetingInviteesTable.invitationTokenHash, `${tokenHash}:%`),
    like(meetingInviteesTable.invitationTokenHash, `%:${tokenHash}:%`),
    like(meetingInviteesTable.invitationTokenHash, `%:${tokenHash}`),
  );
}

async function getMeetingCircle(meeting: typeof meetingsTable.$inferSelect) {
  const [circle] = await db
    .select({
      id: circlesTable.id,
      name: circlesTable.name,
      cadence: circlesTable.cadence,
      brand: circlesTable.brand,
    })
    .from(circlesTable)
    .where(eq(circlesTable.id, meeting.circleId));
  return circle ?? null;
}

function serializeAgendaItem(a: typeof agendaItemsTable.$inferSelect) {
  return {
    id: a.id,
    meetingId: a.meetingId,
    position: a.position,
    title: a.title,
    durationMinutes: a.durationMinutes,
    presenter: a.presenter,
    description: a.description,
  };
}

// Augment meetings with RSVP counts, the requesting attendee's response, and
// the total number of explicitly invited attendees.
async function withResponses(
  rows: (typeof meetingsTable.$inferSelect)[],
  myAttendeeId: number | null,
) {
  if (rows.length === 0) return [];
  const meetingIds = rows.map((r) => r.id);

  const responses = await db
    .select()
    .from(meetingResponsesTable)
    .where(inArray(meetingResponsesTable.meetingId, meetingIds));

  const invitedRows = await db
    .select({ meetingId: meetingInviteesTable.meetingId, attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .where(inArray(meetingInviteesTable.meetingId, meetingIds));

  const invitedByMeeting = new Map<number, Set<number>>();
  for (const invitee of invitedRows) {
    let set = invitedByMeeting.get(invitee.meetingId);
    if (!set) { set = new Set<number>(); invitedByMeeting.set(invitee.meetingId, set); }
    set.add(invitee.attendeeId);
  }

  return rows.map((m) => {
    const invited = invitedByMeeting.get(m.id) ?? new Set<number>();
    // Only count responses from actual invitees, so counts stay consistent with totalInvited.
    const rs = responses.filter((r) => r.meetingId === m.id && invited.has(r.attendeeId));
    const mine = myAttendeeId && invited.has(myAttendeeId)
      ? responses.find((r) => r.meetingId === m.id && r.attendeeId === myAttendeeId)
      : undefined;
    return {
      ...serializeMeeting(m),
      myResponse: mine ? mine.status : null,
      attendingCount: rs.filter((r) => r.status === "attending").length,
      notAttendingCount: rs.filter((r) => r.status === "not_attending").length,
      totalInvited: invited.size,
    };
  });
}

router.get("/meetings", requireAuth, async (req, res): Promise<void> => {
  let rows;
  if (req.session.attendeeRole === "admin") {
    const qCircleId = Array.isArray(req.query.circleId) ? req.query.circleId[0] : req.query.circleId;
    const circleId = qCircleId !== undefined ? parseInt(String(qCircleId), 10) : NaN;
    rows = await db
      .select()
      .from(meetingsTable)
      .where(!isNaN(circleId) ? eq(meetingsTable.circleId, circleId) : undefined)
      .orderBy(desc(meetingsTable.date));
  } else {
    const [me] = await db.select().from(attendeesTable).where(eq(attendeesTable.id, req.session.attendeeId!));
    if (!me) { res.status(401).json({ error: "Not found" }); return; }
    const invitations = await db
      .select({ meetingId: meetingInviteesTable.meetingId })
      .from(meetingInviteesTable)
      .where(eq(meetingInviteesTable.attendeeId, me.id));
    const meetingIds = invitations.map((invitation) => invitation.meetingId);
    rows = meetingIds.length === 0
      ? []
      : await db
        .select()
        .from(meetingsTable)
        .where(and(eq(meetingsTable.circleId, me.circleId), inArray(meetingsTable.id, meetingIds)))
        .orderBy(desc(meetingsTable.date));
  }
  res.json(await withResponses(rows, req.session.attendeeId ?? null));
});

router.post("/meetings", requireAdmin, async (req, res): Promise<void> => {
  const { circleId, date, durationMinutes = 60, notes, slidesPath, keyInsight } = req.body as {
    circleId?: number; date?: string; durationMinutes?: number; notes?: string; slidesPath?: string; keyInsight?: string;
  };
  if (!circleId || !date) {
    res.status(400).json({ error: "circleId and date are required" });
    return;
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
    res.status(400).json({ error: "durationMinutes must be a whole number between 1 and 1440" });
    return;
  }
  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, circleId));
  if (!circle) {
    res.status(400).json({ error: "Hub not found" });
    return;
  }
  const meeting = await db.transaction(async (tx) => {
    const [createdMeeting] = await tx
      .insert(meetingsTable)
      .values({
        circleId,
        date,
        durationMinutes,
        notes: notes ?? null,
        slidesPath: slidesPath ?? null,
        keyInsight: keyInsight ?? null,
      })
      .returning();

    if (circle.cadence !== "one-off") {
      const registrations = await tx
        .select()
        .from(hubRegistrationsTable)
        .where(and(
          eq(hubRegistrationsTable.circleId, circleId),
          isNull(hubRegistrationsTable.attendeeId),
        ));

      for (const registration of registrations) {
        const [createdAttendee] = await tx
          .insert(attendeesTable)
          .values({
            name: registration.name,
            email: registration.email,
            company: registration.company,
            role: "attendee",
            circleId: registration.circleId,
          })
          .onConflictDoNothing()
          .returning();

        const attendee = createdAttendee ?? (
          await tx
            .select()
            .from(attendeesTable)
            .where(and(
              eq(attendeesTable.circleId, registration.circleId),
              eq(attendeesTable.email, registration.email),
            ))
        )[0];

        if (attendee) {
          await tx
            .update(hubRegistrationsTable)
            .set({ attendeeId: attendee.id, promotedAt: new Date() })
            .where(and(
              eq(hubRegistrationsTable.id, registration.id),
              isNull(hubRegistrationsTable.attendeeId),
            ));
        }
      }
    }

    return createdMeeting;
  });

  // Carry the agenda forward: recurring hub meetings typically reuse the same
  // agenda, so seed the new meeting with a copy of the most recent existing
  // meeting's agenda in this hub. Admins can then tweak it via the agenda editor.
  // Best-effort — a failure here must not fail meeting creation.
  if (circle.cadence !== "one-off") {
    try {
      await copyLatestAgendaInto(meeting.id, circleId, meeting.date);
    } catch (err) {
      logger.error({ err, meetingId: meeting.id, circleId }, "Failed to seed agenda from previous meeting");
    }
  }

  res.status(201).json(serializeMeeting(meeting));
});

// Seed a newly created meeting's agenda from the most recent PRIOR meeting in
// the same hub (circle) that actually has agenda items. "Prior" is relative to
// the new meeting's own date (dated on or before it), so backfilling an earlier
// meeting inherits the agenda that preceded it rather than a future meeting's.
// This lets recurring meetings inherit the running agenda, which admins can then
// modify.
async function copyLatestAgendaInto(
  newMeetingId: number,
  circleId: number,
  newMeetingDate: string,
): Promise<void> {
  // Candidate source meetings: same hub, dated on/before the new meeting,
  // excluding the new one, newest first.
  const priorMeetings = await db
    .select({ id: meetingsTable.id })
    .from(meetingsTable)
    .where(
      and(
        eq(meetingsTable.circleId, circleId),
        ne(meetingsTable.id, newMeetingId),
        lte(meetingsTable.date, newMeetingDate),
      ),
    )
    .orderBy(desc(meetingsTable.date), desc(meetingsTable.id));

  for (const prior of priorMeetings) {
    const sourceItems = await db
      .select()
      .from(agendaItemsTable)
      .where(eq(agendaItemsTable.meetingId, prior.id))
      .orderBy(asc(agendaItemsTable.position));

    if (sourceItems.length === 0) continue;

    await db.insert(agendaItemsTable).values(
      sourceItems.map((item, idx) => ({
        meetingId: newMeetingId,
        position: idx + 1,
        title: item.title,
        durationMinutes: item.durationMinutes,
        presenter: item.presenter,
        description: item.description,
      })),
    );
    return; // Only copy from the single most-recent meeting that has an agenda.
  }
}

router.get("/meetings/:id", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  if (req.session.attendeeRole !== "admin") {
    const [invitation] = await db
      .select({ attendeeId: meetingInviteesTable.attendeeId })
      .from(meetingInviteesTable)
      .where(and(eq(meetingInviteesTable.meetingId, id), eq(meetingInviteesTable.attendeeId, req.session.attendeeId!)));
    if (!invitation) { res.status(404).json({ error: "Meeting not found" }); return; }
  }
  const [out] = await withResponses([meeting], req.session.attendeeId ?? null);
  res.json(out);
});

router.patch("/meetings/:id", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const {
    date,
    durationMinutes,
    notes,
    slidesPath,
    keyInsight,
    invitationBody,
    invitationAttachmentPath,
    invitationAttachmentName,
    invitationAttachmentContentType,
  } = req.body as {
    date?: string; durationMinutes?: number; notes?: string; slidesPath?: string; keyInsight?: string;
    invitationBody?: string; invitationAttachmentPath?: string;
    invitationAttachmentName?: string; invitationAttachmentContentType?: string;
  };
  if (
    durationMinutes !== undefined
    && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440)
  ) {
    res.status(400).json({ error: "durationMinutes must be a whole number between 1 and 1440" });
    return;
  }

  const [existing] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!existing) { res.status(404).json({ error: "Meeting not found" }); return; }

  const isInvitationUpdate = invitationBody !== undefined
    || invitationAttachmentPath !== undefined
    || invitationAttachmentName !== undefined
    || invitationAttachmentContentType !== undefined;
  if (isInvitationUpdate) {
    const circle = await getMeetingCircle(existing);
    if (!circle || circle.cadence !== "one-off") {
      res.status(400).json({ error: "Invitation details are only available for one-off events" });
      return;
    }
    const attachmentValues = [invitationAttachmentPath, invitationAttachmentName, invitationAttachmentContentType];
    if (attachmentValues.some((value) => value !== undefined) && attachmentValues.some((value) => !value)) {
      res.status(400).json({ error: "Attachment path, name, and content type must be saved together" });
      return;
    }
    if (invitationAttachmentPath && !invitationAttachmentPath.startsWith("/objects/")) {
      res.status(400).json({ error: "Invitation attachment must use private object storage" });
      return;
    }
    if (
      invitationAttachmentContentType
      && ![
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ].includes(invitationAttachmentContentType)
    ) {
      res.status(400).json({ error: "Invitation attachment must be a PDF, DOC, or DOCX file" });
      return;
    }
    if (invitationAttachmentName && invitationAttachmentName.length > 255) {
      res.status(400).json({ error: "Invitation attachment name is too long" });
      return;
    }
    if (invitationBody !== undefined && invitationBody.length > 10_000) {
      res.status(400).json({ error: "Invitation message is too long" });
      return;
    }
  }

  const updates: Partial<{
    date: string; durationMinutes: number; notes: string; slidesPath: string; keyInsight: string;
    invitationBody: string; invitationAttachmentPath: string;
    invitationAttachmentName: string; invitationAttachmentContentType: string;
  }> = {};
  if (date !== undefined) updates.date = date;
  if (durationMinutes !== undefined) updates.durationMinutes = durationMinutes;
  if (notes !== undefined) updates.notes = notes;
  if (slidesPath !== undefined) updates.slidesPath = slidesPath;
  if (keyInsight !== undefined) updates.keyInsight = keyInsight;
  if (invitationBody !== undefined) updates.invitationBody = invitationBody;
  if (invitationAttachmentPath !== undefined) updates.invitationAttachmentPath = invitationAttachmentPath;
  if (invitationAttachmentName !== undefined) updates.invitationAttachmentName = invitationAttachmentName;
  if (invitationAttachmentContentType !== undefined) updates.invitationAttachmentContentType = invitationAttachmentContentType;
  const [meeting] = await db.update(meetingsTable).set(updates).where(eq(meetingsTable.id, id)).returning();
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  res.json(serializeMeeting(meeting));
});

router.delete("/meetings/:id", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [deleted] = await db.delete(meetingsTable).where(eq(meetingsTable.id, id)).returning();
  if (!deleted) { res.status(404).json({ error: "Meeting not found" }); return; }
  res.sendStatus(204);
});

// Read a meeting's ordered agenda. Attendees may only read agendas for meetings
// they are invited to; admins may read any.
router.get("/meetings/:id/agenda", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (circle?.cadence === "one-off") {
    res.status(400).json({ error: "One-off events do not use agendas" });
    return;
  }

  if (req.session.attendeeRole !== "admin") {
    const [invitation] = await db
      .select({ attendeeId: meetingInviteesTable.attendeeId })
      .from(meetingInviteesTable)
      .where(and(eq(meetingInviteesTable.meetingId, id), eq(meetingInviteesTable.attendeeId, req.session.attendeeId!)));
    if (!invitation) { res.status(404).json({ error: "Meeting not found" }); return; }
  }

  const items = await db
    .select()
    .from(agendaItemsTable)
    .where(eq(agendaItemsTable.meetingId, id))
    .orderBy(asc(agendaItemsTable.position));

  res.json(items.map(serializeAgendaItem));
});

// Replace the full ordered agenda for a meeting (admin only).
router.put("/meetings/:id/agenda", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (circle?.cadence === "one-off") {
    res.status(400).json({ error: "One-off events do not use agendas" });
    return;
  }

  const parsed = SetMeetingAgendaBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid agenda payload",
      fieldErrors: parsed.error.flatten(),
    });
    return;
  }

  // Business rule (not expressible in the JSON-schema contract): titles must be
  // non-empty after trimming.
  for (const item of parsed.data.items) {
    if (item.title.trim() === "") {
      res.status(400).json({ error: "each agenda item requires a non-empty title" }); return;
    }
  }

  const values = parsed.data.items.map((item, idx) => ({
    meetingId: id,
    position: idx + 1,
    title: item.title.trim(),
    durationMinutes: item.durationMinutes ?? null,
    presenter: item.presenter ?? null,
    description: item.description ?? null,
  }));

  const saved = await db.transaction(async (tx) => {
    await tx.delete(agendaItemsTable).where(eq(agendaItemsTable.meetingId, id));
    if (values.length === 0) return [];
    return tx.insert(agendaItemsTable).values(values).returning();
  });

  res.json(saved.map(serializeAgendaItem));
});

async function listInviteesForMeeting(meeting: typeof meetingsTable.$inferSelect) {
  const members = await db
    .select({
      attendeeId: attendeesTable.id,
      attendeeName: attendeesTable.name,
      attendeeEmail: attendeesTable.email,
      attendeeCompany: attendeesTable.company,
    })
    .from(attendeesTable)
    .where(and(eq(attendeesTable.circleId, meeting.circleId), ne(attendeesTable.role, "admin")))
    .orderBy(asc(attendeesTable.name));
  const selected = await db
    .select({
      attendeeId: meetingInviteesTable.attendeeId,
      invitationSentAt: meetingInviteesTable.invitationSentAt,
      invitationSendCount: meetingInviteesTable.invitationSendCount,
    })
    .from(meetingInviteesTable)
    .where(eq(meetingInviteesTable.meetingId, meeting.id));
  const selectedByAttendeeId = new Map(selected.map((invitee) => [invitee.attendeeId, invitee]));
  const responses = await db
    .select({
      attendeeId: meetingResponsesTable.attendeeId,
      status: meetingResponsesTable.status,
    })
    .from(meetingResponsesTable)
    .where(eq(meetingResponsesTable.meetingId, meeting.id));
  const responseByAttendeeId = new Map(responses.map((response) => [response.attendeeId, response.status]));

  return members.map((member) => ({
    ...member,
    invited: selectedByAttendeeId.has(member.attendeeId),
    invitationSentAt: selectedByAttendeeId.get(member.attendeeId)?.invitationSentAt?.toISOString() ?? null,
    invitationSendCount: selectedByAttendeeId.get(member.attendeeId)?.invitationSendCount ?? 0,
    responseStatus: responseByAttendeeId.get(member.attendeeId) ?? "no_response",
  }));
}

router.get("/meetings/:id/invitees", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  res.json(await listInviteesForMeeting(meeting));
});

router.post("/meetings/:id/registrations/:registrationId", requireAdmin, async (req, res): Promise<void> => {
  const rawMeetingId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rawRegistrationId = Array.isArray(req.params.registrationId)
    ? req.params.registrationId[0]
    : req.params.registrationId;
  const meetingId = parseInt(rawMeetingId, 10);
  const registrationId = parseInt(rawRegistrationId, 10);
  if (isNaN(meetingId) || isNaN(registrationId) || meetingId <= 0 || registrationId <= 0) {
    res.status(400).json({ error: "Invalid meeting or registration" });
    return;
  }

  const [meeting] = await db
    .select()
    .from(meetingsTable)
    .where(eq(meetingsTable.id, meetingId));
  if (!meeting) {
    res.status(404).json({ error: "Meeting not found" });
    return;
  }

  const circle = await getMeetingCircle(meeting);
  if (!circle) {
    res.status(404).json({ error: "Hub not found" });
    return;
  }
  if (circle.cadence === "one-off") {
    res.status(400).json({ error: "Public registrations can only be added to recurring meetings" });
    return;
  }

  const [registration] = await db
    .select()
    .from(hubRegistrationsTable)
    .where(and(
      eq(hubRegistrationsTable.id, registrationId),
      eq(hubRegistrationsTable.circleId, meeting.circleId),
    ));
  if (!registration) {
    res.status(404).json({ error: "Registration not found" });
    return;
  }

  const existingByEmail = await db
    .select({ id: attendeesTable.id, role: attendeesTable.role })
    .from(attendeesTable)
    .where(and(
      eq(attendeesTable.circleId, meeting.circleId),
      eq(attendeesTable.email, registration.email),
    ));
  if (existingByEmail[0]?.role === "admin") {
    res.status(400).json({ error: "A public registration cannot be promoted to an administrator" });
    return;
  }

  const attendee = await db.transaction(async (tx) => {
    let current = registration.attendeeId
      ? (await tx
        .select()
        .from(attendeesTable)
        .where(and(
          eq(attendeesTable.id, registration.attendeeId),
          eq(attendeesTable.circleId, meeting.circleId),
        )))[0]
      : undefined;

    if (!current) {
      const [created] = await tx
        .insert(attendeesTable)
        .values({
          name: registration.name,
          email: registration.email,
          company: registration.company,
          role: "attendee",
          circleId: meeting.circleId,
        })
        .onConflictDoNothing()
        .returning();
      current = created ?? (
        await tx
          .select()
          .from(attendeesTable)
          .where(and(
            eq(attendeesTable.circleId, meeting.circleId),
            eq(attendeesTable.email, registration.email),
          ))
      )[0];
    }

    if (!current || current.role === "admin") {
      return null;
    }

    await tx
      .update(hubRegistrationsTable)
      .set({
        attendeeId: current.id,
        promotedAt: registration.promotedAt ?? new Date(),
      })
      .where(and(
        eq(hubRegistrationsTable.id, registration.id),
        isNull(hubRegistrationsTable.attendeeId),
      ));

    await tx
      .insert(meetingInviteesTable)
      .values({ meetingId, attendeeId: current.id })
      .onConflictDoNothing();

    return current;
  });

  if (!attendee) {
    res.status(400).json({ error: "Registration could not be promoted to an attendee" });
    return;
  }

  let invitee = (await listInviteesForMeeting(meeting))
    .find((candidate) => candidate.attendeeId === attendee.id);
  if (!invitee) {
    res.status(500).json({ error: "Invitee could not be added to the meeting" });
    return;
  }

  if (!invitee.invitationSentAt) {
    const applicationUrl = getApplicationUrl(req);
    if (applicationUrl) {
      await sendMeetingInvitationEmails(
        meeting,
        [attendee.id],
        `${applicationUrl}/meetings`,
        applicationUrl,
      );
      invitee = (await listInviteesForMeeting(meeting))
        .find((candidate) => candidate.attendeeId === attendee.id) ?? invitee;
    }
  }

  res.json(invitee);
});

router.put("/meetings/:id/invitees", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const parsed = SetMeetingInviteesBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid invitee payload", fieldErrors: parsed.error.flatten() });
    return;
  }
  const attendeeIds = parsed.data.attendeeIds;
  if (
    attendeeIds.some((attendeeId) => !Number.isInteger(attendeeId) || attendeeId <= 0) ||
    new Set(attendeeIds).size !== attendeeIds.length
  ) {
    res.status(400).json({ error: "attendeeIds must contain unique positive integers" });
    return;
  }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }

  const eligibleAttendees = await db
    .select({ id: attendeesTable.id })
    .from(attendeesTable)
    .where(and(eq(attendeesTable.circleId, meeting.circleId), ne(attendeesTable.role, "admin")));
  const eligibleIds = new Set(eligibleAttendees.map((attendee) => attendee.id));
  if (attendeeIds.some((attendeeId) => !eligibleIds.has(attendeeId))) {
    res.status(400).json({ error: "All invitees must be non-admin members of this Hub" });
    return;
  }

  const existingInvitees = await db
    .select({
      attendeeId: meetingInviteesTable.attendeeId,
      invitationSentAt: meetingInviteesTable.invitationSentAt,
    })
    .from(meetingInviteesTable)
    .where(eq(meetingInviteesTable.meetingId, id));
  const existingResponses = await db
    .select({ attendeeId: meetingResponsesTable.attendeeId })
    .from(meetingResponsesTable)
    .where(eq(meetingResponsesTable.meetingId, id));
  const protectedInviteeIds = new Set([
    ...existingInvitees
      .filter((invitee) => invitee.invitationSentAt !== null)
      .map((invitee) => invitee.attendeeId),
    ...existingResponses.map((response) => response.attendeeId),
  ]);
  const effectiveAttendeeIds = [...new Set([...attendeeIds, ...protectedInviteeIds])];
  const nextInviteeIds = new Set(effectiveAttendeeIds);
  const existingInviteeIds = new Set(existingInvitees.map((invitee) => invitee.attendeeId));
  const addedAttendeeIds = effectiveAttendeeIds.filter((attendeeId) => !existingInviteeIds.has(attendeeId));
  const removedAttendeeIds = existingInvitees
    .map((invitee) => invitee.attendeeId)
    .filter((attendeeId) => !nextInviteeIds.has(attendeeId));

  await db.transaction(async (tx) => {
    if (removedAttendeeIds.length > 0) {
      await tx
        .select({ id: meetingInviteesTable.id })
        .from(meetingInviteesTable)
        .where(and(
          eq(meetingInviteesTable.meetingId, id),
          inArray(meetingInviteesTable.attendeeId, removedAttendeeIds),
        ))
        .for("update");
      await tx
        .delete(meetingResponsesTable)
        .where(and(eq(meetingResponsesTable.meetingId, id), inArray(meetingResponsesTable.attendeeId, removedAttendeeIds)));
    }
    if (removedAttendeeIds.length > 0) {
      await tx
        .delete(meetingInviteesTable)
        .where(and(eq(meetingInviteesTable.meetingId, id), inArray(meetingInviteesTable.attendeeId, removedAttendeeIds)));
    }
    if (addedAttendeeIds.length > 0) {
      await tx.insert(meetingInviteesTable).values(
        addedAttendeeIds.map((attendeeId) => ({ meetingId: id, attendeeId })),
      );
    }
  });

  res.json(await listInviteesForMeeting(meeting));
});

router.put("/meetings/:id/invitees/:attendeeId/response", requireAdmin, async (req, res): Promise<void> => {
  const rawMeetingId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rawAttendeeId = Array.isArray(req.params.attendeeId)
    ? req.params.attendeeId[0]
    : req.params.attendeeId;
  const meetingId = parseInt(rawMeetingId, 10);
  const attendeeId = parseInt(rawAttendeeId, 10);
  if (
    !Number.isInteger(meetingId)
    || meetingId <= 0
    || !Number.isInteger(attendeeId)
    || attendeeId <= 0
  ) {
    res.status(400).json({ error: "Invalid meeting or attendee" });
    return;
  }

  const parsed = SetMeetingInviteeResponseBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid RSVP status", fieldErrors: parsed.error.flatten() });
    return;
  }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, meetingId));
  if (!meeting) {
    res.status(404).json({ error: "Meeting not found" });
    return;
  }
  const circle = await getMeetingCircle(meeting);
  if (!circle) {
    res.status(404).json({ error: "Hub not found" });
    return;
  }

  const [invitee] = await db
    .select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .where(and(
      eq(meetingInviteesTable.meetingId, meetingId),
      eq(meetingInviteesTable.attendeeId, attendeeId),
    ));
  if (!invitee) {
    res.status(404).json({ error: "Invitee not found" });
    return;
  }

  const { status } = parsed.data;
  if (status === "no_response") {
    await db
      .delete(meetingResponsesTable)
      .where(and(
        eq(meetingResponsesTable.meetingId, meetingId),
        eq(meetingResponsesTable.attendeeId, attendeeId),
      ));
  } else {
    await db
      .insert(meetingResponsesTable)
      .values({ meetingId, attendeeId, status, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [meetingResponsesTable.meetingId, meetingResponsesTable.attendeeId],
        set: { status, updatedAt: new Date() },
      });
  }

  const updatedInvitee = (await listInviteesForMeeting(meeting))
    .find((candidate) => candidate.attendeeId === attendeeId);
  if (!updatedInvitee) {
    res.status(404).json({ error: "Invitee not found" });
    return;
  }
  res.json(updatedInvitee);
});

async function sendMeetingInvitationEmails(
  meeting: typeof meetingsTable.$inferSelect,
  attendeeIds: number[],
  meetingLink: string,
  applicationUrl: string,
  options: { forceResend?: boolean; stopOnRateLimit?: boolean } = {},
): Promise<{ sentCount: number; failures: OneOffInvitationFailure[]; retryAfterSeconds?: number }> {
  const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, meeting.circleId));
  const circleName = circle?.name ?? "Kinetics Group Innovation Hub";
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
  const recipients = await db
    .select({
      inviteeId: meetingInviteesTable.id,
      attendeeId: attendeesTable.id,
      name: attendeesTable.name,
      email: attendeesTable.email,
    })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .where(and(
      eq(meetingInviteesTable.meetingId, meeting.id),
      eq(attendeesTable.circleId, meeting.circleId),
      ne(attendeesTable.role, "admin"),
      inArray(meetingInviteesTable.attendeeId, attendeeIds),
      options.forceResend ? undefined : isNull(meetingInviteesTable.invitationSentAt),
    ));

  let sentCount = 0;
  const failures: OneOffInvitationFailure[] = [];
  for (const recipient of recipients) {
    const invitationToken = createInvitationToken();
    try {
      const delivery = await sendEmail({
        to: recipient.email,
        subject: `You're invited: ${circleName} meeting`,
        html: buildMeetingInvitationEmail(
          recipient.name,
          circleName,
          meeting.date,
          meetingLink,
          `${applicationUrl}/meeting-rsvp/${invitationToken}`,
          normalizeHubBrand(circle?.brand),
        ),
        attachments: icsContent
          ? [{ filename: "meeting.ics", content: icsContent, contentType: "text/calendar; method=REQUEST" }]
          : undefined,
      });
      if (!delivery.sent) {
        failures.push({ attendeeId: recipient.attendeeId, attendeeName: recipient.name, error: "Email delivery failed" });
        continue;
      }
      const tokenHash = hashInvitationToken(invitationToken);
      await db
        .update(meetingInviteesTable)
        .set({
          invitationTokenHash: sql`concat_ws(':', nullif(${meetingInviteesTable.invitationTokenHash}, ''), ${tokenHash}::text)`,
          invitationSentAt: new Date(),
          invitationSendCount: sql`${meetingInviteesTable.invitationSendCount} + 1`,
        })
        .where(eq(meetingInviteesTable.id, recipient.inviteeId));
      sentCount += 1;
    } catch (err) {
      if (options.stopOnRateLimit && err instanceof GraphRateLimitError) {
        logger.warn({ meetingId: meeting.id, retryAfterSeconds: err.retryAfterSeconds }, "Graph throttled recurring invitation batch");
        return { sentCount, failures, retryAfterSeconds: err.retryAfterSeconds };
      }
      logger.error({ err, meetingId: meeting.id, attendeeId: recipient.attendeeId }, "Failed to send meeting invitation");
      failures.push({ attendeeId: recipient.attendeeId, attendeeName: recipient.name, error: "Email delivery failed" });
    }
  }
  return { sentCount, failures };
}

type OneOffInvitationFailure = {
  attendeeId: number;
  attendeeName: string;
  error: string;
};

router.post("/meetings/:id/recurring-invitations/send", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence === "one-off") {
    res.status(400).json({ error: "Only recurring meetings use this action" }); return;
  }
  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) { res.status(503).json({ error: "Public application URL is not configured" }); return; }
  const unsent = await db.select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .where(and(eq(meetingInviteesTable.meetingId, id), isNull(meetingInviteesTable.invitationSentAt)));
  const result = unsent.length
    ? await sendMeetingInvitationEmails(meeting, unsent.map((row) => row.attendeeId), `${applicationUrl}/meetings`, applicationUrl)
    : { sentCount: 0, failures: [] };
  res.json(result);
});

router.post("/meetings/:id/recurring-invitations/:attendeeId/resend", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const attendeeId = Number(req.params.attendeeId);
  if (![id, attendeeId].every((value) => Number.isSafeInteger(value) && value > 0)) {
    res.status(400).json({ error: "Invalid meeting or attendee id" }); return;
  }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence === "one-off") {
    res.status(400).json({ error: "Only recurring meetings use this action" }); return;
  }
  const [invitee] = await db.select({ sentAt: meetingInviteesTable.invitationSentAt })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, and(
      eq(meetingInviteesTable.attendeeId, attendeesTable.id),
      eq(attendeesTable.circleId, meeting.circleId),
      ne(attendeesTable.role, "admin"),
    ))
    .where(and(eq(meetingInviteesTable.meetingId, id), eq(meetingInviteesTable.attendeeId, attendeeId)));
  if (!invitee) { res.status(404).json({ error: "Invitee not found" }); return; }
  if (!invitee.sentAt) { res.status(400).json({ error: "Send the first invitation before a reminder" }); return; }
  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) { res.status(503).json({ error: "Public application URL is not configured" }); return; }
  res.json(await sendMeetingInvitationEmails(meeting, [attendeeId], `${applicationUrl}/meetings`, applicationUrl, { forceResend: true }));
});

async function sendOneOffInvitationEmails(
  req: Parameters<typeof getApplicationUrl>[0],
  meeting: typeof meetingsTable.$inferSelect,
  attendeeIds: number[],
  options: { forceResend: boolean; onlyNonresponders?: boolean; sentBefore?: Date; stopOnRateLimit?: boolean },
): Promise<{ sentCount: number; failures: OneOffInvitationFailure[]; retryAfterSeconds?: number }> {
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence !== "one-off") {
    throw new Error("One-off event not found");
  }
  if (
    !meeting.invitationAttachmentPath
    || !meeting.invitationAttachmentName
    || !meeting.invitationAttachmentContentType
  ) {
    throw new Error("Upload an invitation file before sending invitations");
  }

  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) {
    throw new Error("The public application URL is not configured");
  }

  let attachmentContent: Buffer;
  try {
    const attachmentFile = await objectStorageService.getObjectEntityFile(meeting.invitationAttachmentPath);
    const [content] = await attachmentFile.download();
    attachmentContent = content;
  } catch (err) {
    logger.error({ err, meetingId: meeting.id }, "Unable to load one-off invitation attachment");
    throw new Error("The uploaded invitation file is unavailable");
  }

  const recipients = await db
    .select({
      inviteeId: meetingInviteesTable.id,
      attendeeId: attendeesTable.id,
      attendeeName: attendeesTable.name,
      attendeeEmail: attendeesTable.email,
    })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .leftJoin(meetingResponsesTable, and(
      eq(meetingResponsesTable.meetingId, meeting.id),
      eq(meetingResponsesTable.attendeeId, meetingInviteesTable.attendeeId),
    ))
    .where(
      and(
        eq(meetingInviteesTable.meetingId, meeting.id),
        eq(attendeesTable.circleId, meeting.circleId),
        ne(attendeesTable.role, "admin"),
        inArray(meetingInviteesTable.attendeeId, attendeeIds),
        options.forceResend ? undefined : isNull(meetingInviteesTable.invitationSentAt),
        options.onlyNonresponders ? isNotNull(meetingInviteesTable.invitationSentAt) : undefined,
        options.onlyNonresponders ? or(isNull(meetingResponsesTable.id), eq(meetingResponsesTable.status, "no_response")) : undefined,
        options.sentBefore ? lt(meetingInviteesTable.invitationSentAt, options.sentBefore) : undefined,
      ),
    );

  const icsContent = await buildMeetingIcs({
    meetingId: meeting.id,
    circleName: circle.name,
    dateIso: meeting.date,
    durationMinutes: meeting.durationMinutes,
    agenda: [],
    method: "REQUEST",
  });

  let sentCount = 0;
  const failures: OneOffInvitationFailure[] = [];
  for (const recipient of recipients) {
    const rawToken = createInvitationToken();
    const rsvpLink = `${applicationUrl}/one-off-rsvp/${encodeURIComponent(rawToken)}`;
    try {
      const delivery = await sendEmail({
        to: recipient.attendeeEmail,
        subject: `You're invited: ${circle.name}`,
        html: buildOneOffInvitationEmail(
          recipient.attendeeName,
          circle.name,
          meeting.date,
          meeting.keyInsight,
          meeting.notes,
          meeting.invitationBody,
          rsvpLink,
          normalizeHubBrand(circle.brand),
        ),
        attachments: [
          {
            filename: meeting.invitationAttachmentName,
            content: attachmentContent,
            contentType: meeting.invitationAttachmentContentType,
          },
          ...(icsContent
            ? [{ filename: "event.ics", content: icsContent, contentType: "text/calendar; method=REQUEST" }]
            : []),
        ],
      });

      if (!delivery.sent) {
        failures.push({
          attendeeId: recipient.attendeeId,
          attendeeName: recipient.attendeeName,
          error: "SMTP is not configured",
        });
        continue;
      }

      const sentAt = new Date();
      const tokenHash = hashInvitationToken(rawToken);
      await db
        .update(meetingInviteesTable)
        .set({
          invitationTokenHash: sql`concat_ws(':', nullif(${meetingInviteesTable.invitationTokenHash}, ''), ${tokenHash}::text)`,
          invitationSentAt: sentAt,
          invitationSendCount: sql`${meetingInviteesTable.invitationSendCount} + 1`,
        })
        .where(eq(meetingInviteesTable.id, recipient.inviteeId));
      sentCount += 1;
    } catch (err) {
      if (options.stopOnRateLimit && err instanceof GraphRateLimitError) {
        logger.warn({ meetingId: meeting.id, retryAfterSeconds: err.retryAfterSeconds }, "Graph throttled one-off reminder batch");
        return { sentCount, failures, retryAfterSeconds: err.retryAfterSeconds };
      }
      logger.error(
        { err, meetingId: meeting.id, attendeeId: recipient.attendeeId },
        "Failed to send one-off invitation",
      );
      failures.push({
        attendeeId: recipient.attendeeId,
        attendeeName: recipient.attendeeName,
        error: "Email delivery failed",
      });
    }
  }
  return { sentCount, failures };
}

router.post("/meetings/:id/one-off-invitations/send", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  if (
    !meeting.invitationAttachmentPath
    || !meeting.invitationAttachmentName
    || !meeting.invitationAttachmentContentType
  ) {
    res.status(400).json({ error: "Upload an invitation file before sending invitations" });
    return;
  }

  const pending = await db
    .select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .where(and(eq(meetingInviteesTable.meetingId, id), isNull(meetingInviteesTable.invitationSentAt)));
  if (pending.length === 0) {
    res.json({ sentCount: 0, failures: [] });
    return;
  }

  try {
    const result = await sendOneOffInvitationEmails(req, meeting, pending.map((row) => row.attendeeId), {
      forceResend: false,
    });
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unable to send invitations";
    res.status(400).json({ error: message });
  }
});

async function unsentInvitationCandidates(meeting: typeof meetingsTable.$inferSelect, afterAttendeeId = 0, limit?: number) {
  const query = db.select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, and(
      eq(meetingInviteesTable.attendeeId, attendeesTable.id),
      eq(attendeesTable.circleId, meeting.circleId),
      ne(attendeesTable.role, "admin"),
    ))
    .where(and(
      eq(meetingInviteesTable.meetingId, meeting.id),
      isNull(meetingInviteesTable.invitationSentAt),
      gt(meetingInviteesTable.attendeeId, afterAttendeeId),
    ))
    .orderBy(asc(meetingInviteesTable.attendeeId));
  return limit ? query.limit(limit) : query;
}

// Recheck eligibility only after the previous request for this meeting has
// completed; two tabs must not both select the same unsent recipient.
const meetingSendQueues = new Map<number, Promise<void>>();
async function serializeMeetingSend(id: number, action: () => Promise<void>): Promise<void> {
  const previous = meetingSendQueues.get(id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  meetingSendQueues.set(id, current);
  await previous;
  try {
    await action();
  } finally {
    release();
    if (meetingSendQueues.get(id) === current) meetingSendQueues.delete(id);
  }
}

router.post("/meetings/:id/invitations/initial-batch", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle) { res.status(404).json({ error: "Hub not found" }); return; }
  if (circle.cadence === "one-off" && (!meeting.invitationAttachmentPath || !meeting.invitationAttachmentName || !meeting.invitationAttachmentContentType)) {
    res.status(400).json({ error: "Upload an invitation file before sending invitations" }); return;
  }
  if (!getApplicationUrl(req)) { res.status(503).json({ error: "Public application URL is not configured" }); return; }
  const eligible = await unsentInvitationCandidates(meeting);
  res.json({ eligibleCount: eligible.length });
});

router.post("/meetings/:id/invitations/initial-batch/next", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const parsed = SendNextInitialInvitationBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid invitation batch cursor" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle) { res.status(404).json({ error: "Hub not found" }); return; }
  const applicationUrl = getApplicationUrl(req);
  if (!applicationUrl) { res.status(503).json({ error: "Public application URL is not configured" }); return; }
  await serializeMeetingSend(id, async () => {
    const [recipient] = await unsentInvitationCandidates(meeting, parsed.data.afterAttendeeId, 1);
    if (!recipient) {
      res.json({ sentCount: 0, failures: [], processed: 0, nextCursor: null, retryAfterSeconds: null });
      return;
    }
    try {
      const result = circle.cadence === "one-off"
        ? await sendOneOffInvitationEmails(req, meeting, [recipient.attendeeId], { forceResend: false, stopOnRateLimit: true })
        : await sendMeetingInvitationEmails(meeting, [recipient.attendeeId], `${applicationUrl}/meetings`, applicationUrl, { stopOnRateLimit: true });
      if (result.retryAfterSeconds) {
        res.json({ sentCount: 0, failures: [], processed: 0, nextCursor: parsed.data.afterAttendeeId, retryAfterSeconds: result.retryAfterSeconds });
      } else {
        res.json({
          sentCount: result.sentCount,
          failures: result.failures,
          processed: 1,
          nextCursor: recipient.attendeeId,
          retryAfterSeconds: null,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to send invitation";
      res.status(400).json({ error: message });
    }
  });
});

router.post("/meetings/:id/one-off-invitations/remind-nonresponders", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence !== "one-off") {
    res.status(400).json({ error: "Only one-off meetings use this action" }); return;
  }

  const eligible = await db.select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, and(
      eq(meetingInviteesTable.attendeeId, attendeesTable.id),
      eq(attendeesTable.circleId, meeting.circleId),
      ne(attendeesTable.role, "admin"),
    ))
    .leftJoin(meetingResponsesTable, and(
      eq(meetingResponsesTable.meetingId, id),
      eq(meetingResponsesTable.attendeeId, meetingInviteesTable.attendeeId),
    ))
    .where(and(
      eq(meetingInviteesTable.meetingId, id),
      isNotNull(meetingInviteesTable.invitationSentAt),
      or(isNull(meetingResponsesTable.id), eq(meetingResponsesTable.status, "no_response")),
    ));
  if (eligible.length === 0) { res.json({ sentCount: 0, failures: [] }); return; }

  try {
    res.json(await sendOneOffInvitationEmails(req, meeting, eligible.map((row) => row.attendeeId), {
      forceResend: true,
      onlyNonresponders: true,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unable to send reminders";
    res.status(400).json({ error: message });
  }
});

const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

async function oneOffReminderCandidates(
  meeting: typeof meetingsTable.$inferSelect,
  sentBefore: Date,
  afterAttendeeId = 0,
  limit?: number,
) {
  const query = db.select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, and(
      eq(meetingInviteesTable.attendeeId, attendeesTable.id),
      eq(attendeesTable.circleId, meeting.circleId),
      ne(attendeesTable.role, "admin"),
    ))
    .leftJoin(meetingResponsesTable, and(
      eq(meetingResponsesTable.meetingId, meeting.id),
      eq(meetingResponsesTable.attendeeId, meetingInviteesTable.attendeeId),
    ))
    .where(and(
      eq(meetingInviteesTable.meetingId, meeting.id),
      isNotNull(meetingInviteesTable.invitationSentAt),
      lt(meetingInviteesTable.invitationSentAt, sentBefore),
      gt(meetingInviteesTable.attendeeId, afterAttendeeId),
      or(isNull(meetingResponsesTable.id), eq(meetingResponsesTable.status, "no_response")),
    ))
    .orderBy(asc(meetingInviteesTable.attendeeId));
  return limit ? query.limit(limit) : query;
}

router.post("/meetings/:id/one-off-invitations/reminder-batch", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence !== "one-off") {
    res.status(400).json({ error: "Only one-off meetings use this action" }); return;
  }
  if (!meeting.invitationAttachmentPath || !meeting.invitationAttachmentName || !meeting.invitationAttachmentContentType) {
    res.status(400).json({ error: "Upload an invitation file before sending reminders" }); return;
  }

  const cutoff = new Date();
  const eligible = await oneOffReminderCandidates(meeting, new Date(cutoff.getTime() - REMINDER_COOLDOWN_MS));
  res.json({ cutoff: cutoff.toISOString(), eligibleCount: eligible.length });
});

router.post("/meetings/:id/one-off-invitations/reminder-batch/next", requireAdmin, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid meeting id" }); return; }
  const parsed = SendNextOneOffReminderBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid reminder batch cursor" }); return; }
  const { cutoff, afterAttendeeId } = parsed.data;
  const startedAt = new Date(cutoff);
  if (Number.isNaN(startedAt.getTime()) || startedAt.getTime() > Date.now()) {
    res.status(400).json({ error: "Invalid reminder batch cutoff" }); return;
  }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const circle = await getMeetingCircle(meeting);
  if (!circle || circle.cadence !== "one-off") {
    res.status(400).json({ error: "Only one-off meetings use this action" }); return;
  }
  const sentBefore = new Date(startedAt.getTime() - REMINDER_COOLDOWN_MS);
  await serializeMeetingSend(id, async () => {
    const [recipient] = await oneOffReminderCandidates(meeting, sentBefore, afterAttendeeId, 1);
    if (!recipient) {
      res.json({ sentCount: 0, failures: [], processed: 0, nextCursor: null, retryAfterSeconds: null });
      return;
    }
    try {
      const result = await sendOneOffInvitationEmails(req, meeting, [recipient.attendeeId], {
        forceResend: true,
        onlyNonresponders: true,
        sentBefore,
        stopOnRateLimit: true,
      });
      if (result.retryAfterSeconds) {
        res.json({ sentCount: 0, failures: [], processed: 0, nextCursor: afterAttendeeId, retryAfterSeconds: result.retryAfterSeconds });
      } else {
        res.json({
          sentCount: result.sentCount,
          failures: result.failures,
          processed: result.sentCount + result.failures.length,
          nextCursor: recipient.attendeeId,
          retryAfterSeconds: null,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to send reminder";
      res.status(400).json({ error: message });
    }
  });
});

router.post("/meetings/:id/one-off-invitations/:attendeeId/resend", requireAdmin, async (req, res): Promise<void> => {
  const rawMeetingId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const rawAttendeeId = Array.isArray(req.params.attendeeId) ? req.params.attendeeId[0] : req.params.attendeeId;
  const id = parseInt(rawMeetingId, 10);
  const attendeeId = parseInt(rawAttendeeId, 10);
  if (isNaN(id) || isNaN(attendeeId)) { res.status(400).json({ error: "Invalid identifier" }); return; }
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }
  const [invitee] = await db
    .select({ id: meetingInviteesTable.id })
    .from(meetingInviteesTable)
    .where(and(eq(meetingInviteesTable.meetingId, id), eq(meetingInviteesTable.attendeeId, attendeeId)));
  if (!invitee) { res.status(404).json({ error: "Invitee not found" }); return; }

  try {
    const result = await sendOneOffInvitationEmails(req, meeting, [attendeeId], { forceResend: true });
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unable to resend invitation";
    res.status(400).json({ error: message });
  }
});

async function findOneOffRsvp(token: string) {
  if (!/^[a-f0-9]{64}$/i.test(token)) return null;
  const [invitation] = await db
    .select({
      attendeeId: attendeesTable.id,
      attendeeName: attendeesTable.name,
      meetingId: meetingsTable.id,
      meetingDate: meetingsTable.date,
      circleName: circlesTable.name,
      circleBrand: circlesTable.brand,
      circleCadence: circlesTable.cadence,
      invitationBody: meetingsTable.invitationBody,
    })
    .from(meetingInviteesTable)
    .innerJoin(meetingsTable, eq(meetingInviteesTable.meetingId, meetingsTable.id))
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .innerJoin(circlesTable, eq(meetingsTable.circleId, circlesTable.id))
    .where(matchesInvitationHash(hashInvitationToken(token)));
  return invitation?.circleCadence === "one-off" ? invitation : null;
}

async function findRecurringMeetingRsvp(token: string) {
  if (!/^[a-f0-9]{64}$/i.test(token)) return null;
  const [invitation] = await db
    .select({
      attendeeId: attendeesTable.id,
      attendeeName: attendeesTable.name,
      meetingId: meetingsTable.id,
      meetingDate: meetingsTable.date,
      circleName: circlesTable.name,
      circleBrand: circlesTable.brand,
      circleCadence: circlesTable.cadence,
    })
    .from(meetingInviteesTable)
    .innerJoin(meetingsTable, eq(meetingInviteesTable.meetingId, meetingsTable.id))
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .innerJoin(circlesTable, eq(meetingsTable.circleId, circlesTable.id))
    .where(matchesInvitationHash(hashInvitationToken(token)));
  return invitation && invitation.circleCadence !== "one-off" ? invitation : null;
}

async function serializeRecurringMeetingRsvp(
  invitation: NonNullable<Awaited<ReturnType<typeof findRecurringMeetingRsvp>>>,
) {
  const [response] = await db
    .select({ status: meetingResponsesTable.status })
    .from(meetingResponsesTable)
    .where(and(
      eq(meetingResponsesTable.meetingId, invitation.meetingId),
      eq(meetingResponsesTable.attendeeId, invitation.attendeeId),
    ));
  return {
    meetingId: invitation.meetingId,
    circleName: invitation.circleName,
    brand: normalizeHubBrand(invitation.circleBrand),
    date: invitation.meetingDate,
    attendeeName: invitation.attendeeName,
    status: response?.status ?? "no_response",
  };
}

router.get("/meeting-rsvp/:token", async (req, res): Promise<void> => {
  const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  const invitation = await findRecurringMeetingRsvp(token);
  if (!invitation) {
    res.status(404).json({ error: "Invitation not found" });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json(await serializeRecurringMeetingRsvp(invitation));
});

router.put("/meeting-rsvp/:token", async (req, res): Promise<void> => {
  const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  const { status } = req.body as { status?: string };
  if (status !== "attending" && status !== "not_attending") {
    res.status(400).json({ error: "status must be 'attending' or 'not_attending'" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    if (!/^[a-f0-9]{64}$/i.test(token)) return null;
    const [lockedInvitee] = await tx
      .select({
        id: meetingInviteesTable.id,
        meetingId: meetingInviteesTable.meetingId,
        attendeeId: meetingInviteesTable.attendeeId,
      })
      .from(meetingInviteesTable)
      .where(matchesInvitationHash(hashInvitationToken(token)))
      .for("update");
    if (!lockedInvitee) return null;

    const [invitation] = await tx
      .select({
        attendeeId: attendeesTable.id,
        attendeeName: attendeesTable.name,
        meetingId: meetingsTable.id,
        meetingDate: meetingsTable.date,
        circleName: circlesTable.name,
        circleBrand: circlesTable.brand,
        circleCadence: circlesTable.cadence,
      })
      .from(meetingInviteesTable)
      .innerJoin(meetingsTable, eq(meetingInviteesTable.meetingId, meetingsTable.id))
      .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
      .innerJoin(circlesTable, eq(meetingsTable.circleId, circlesTable.id))
      .where(eq(meetingInviteesTable.id, lockedInvitee.id));
    if (!invitation || invitation.circleCadence === "one-off") return null;

    await tx
      .insert(meetingResponsesTable)
      .values({
        meetingId: invitation.meetingId,
        attendeeId: invitation.attendeeId,
        status,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [meetingResponsesTable.meetingId, meetingResponsesTable.attendeeId],
        set: { status, updatedAt: new Date() },
      });
    return {
      meetingId: invitation.meetingId,
      circleName: invitation.circleName,
      brand: normalizeHubBrand(invitation.circleBrand),
      date: invitation.meetingDate,
      attendeeName: invitation.attendeeName,
      status,
    };
  });
  if (!result) {
    res.status(404).json({ error: "Invitation not found" });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json(result);
});

async function serializeOneOffRsvp(invitation: NonNullable<Awaited<ReturnType<typeof findOneOffRsvp>>>) {
  const [response] = await db
    .select({ status: meetingResponsesTable.status })
    .from(meetingResponsesTable)
    .where(
      and(
        eq(meetingResponsesTable.meetingId, invitation.meetingId),
        eq(meetingResponsesTable.attendeeId, invitation.attendeeId),
      ),
    );
  return {
    meetingId: invitation.meetingId,
    circleName: invitation.circleName,
    brand: normalizeHubBrand(invitation.circleBrand),
    date: invitation.meetingDate,
    invitationBody: invitation.invitationBody,
    status: response?.status ?? "no_response",
  };
}

router.get("/one-off-rsvp/:token", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  const invitation = await findOneOffRsvp(raw);
  if (!invitation) { res.status(404).json({ error: "Invitation not found" }); return; }
  res.json(await serializeOneOffRsvp(invitation));
});

router.put("/one-off-rsvp/:token", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  const { status } = req.body as { status?: string };
  if (status !== "attending" && status !== "not_attending") {
    res.status(400).json({ error: "status must be 'attending' or 'not_attending'" });
    return;
  }
  const invitation = await findOneOffRsvp(raw);
  if (!invitation) { res.status(404).json({ error: "Invitation not found" }); return; }
  await db
    .insert(meetingResponsesTable)
    .values({
      meetingId: invitation.meetingId,
      attendeeId: invitation.attendeeId,
      status,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [meetingResponsesTable.meetingId, meetingResponsesTable.attendeeId],
      set: { status, updatedAt: new Date() },
    });
  res.json(await serializeOneOffRsvp(invitation));
});

// Set / change the current attendee's RSVP for a meeting (opt in or out).
router.put("/meetings/:id/response", requireAuth, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const { status } = req.body as { status?: string };
  if (status !== "attending" && status !== "not_attending") {
    res.status(400).json({ error: "status must be 'attending' or 'not_attending'" });
    return;
  }

  const attendeeId = req.session.attendeeId!;
  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }

  const [me] = await db.select().from(attendeesTable).where(eq(attendeesTable.id, attendeeId));
  if (!me) { res.status(401).json({ error: "Not found" }); return; }
  const [invitation] = await db
    .select({ attendeeId: meetingInviteesTable.attendeeId })
    .from(meetingInviteesTable)
    .where(and(eq(meetingInviteesTable.meetingId, id), eq(meetingInviteesTable.attendeeId, attendeeId)));
  if (me.role === "admin" || !invitation) {
    res.status(403).json({ error: "Only invited members can RSVP" }); return;
  }

  await db
    .insert(meetingResponsesTable)
    .values({ meetingId: id, attendeeId, status, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [meetingResponsesTable.meetingId, meetingResponsesTable.attendeeId],
      set: { status, updatedAt: new Date() },
    });

  const [out] = await withResponses([meeting], attendeeId);
  res.json(out);

  // After persisting the RSVP and responding, send a confirmation email with an
  // .ics invite for "attending" responses. Email failures (or absent SMTP) must
  // never break the RSVP write, so this runs post-response and swallows errors.
  if (status === "attending") {
    void (async () => {
      try {
        const [circle] = await db.select().from(circlesTable).where(eq(circlesTable.id, meeting.circleId));
        const circleName = circle?.name ?? "Kinetics Group Innovation Hub";

        const agendaRows = await db
          .select()
          .from(agendaItemsTable)
          .where(eq(agendaItemsTable.meetingId, id))
          .orderBy(asc(agendaItemsTable.position));

        const agenda: AgendaSummaryItem[] = agendaRows.map((a) => ({
          position: a.position,
          title: a.title,
          durationMinutes: a.durationMinutes,
          presenter: a.presenter,
          description: a.description,
        }));

        const icsContent = await buildMeetingIcs({
          meetingId: id,
          circleName,
          dateIso: meeting.date,
          durationMinutes: meeting.durationMinutes,
          agenda,
        });

        await sendEmail({
          to: me.email,
          subject: `You're confirmed: ${circleName} meeting`,
          html: buildRsvpConfirmationEmail(me.name, circleName, meeting.date, agenda, normalizeHubBrand(circle?.brand)),
          attachments: icsContent
            ? [{ filename: "meeting.ics", content: icsContent, contentType: "text/calendar" }]
            : undefined,
        });
      } catch (err) {
        logger.error({ err, meetingId: id, attendeeId }, "Failed to send RSVP confirmation email");
      }
    })();
  }
});

// Admin: full RSVP roster for a meeting (only invited attendees + their status).
router.get("/meetings/:id/responses", requireAdmin, async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [meeting] = await db.select().from(meetingsTable).where(eq(meetingsTable.id, id));
  if (!meeting) { res.status(404).json({ error: "Meeting not found" }); return; }

  const members = await db
    .select({
      attendeeId: attendeesTable.id,
      attendeeName: attendeesTable.name,
      attendeeCompany: attendeesTable.company,
    })
    .from(meetingInviteesTable)
    .innerJoin(attendeesTable, eq(meetingInviteesTable.attendeeId, attendeesTable.id))
    .where(eq(meetingInviteesTable.meetingId, id))
    .orderBy(asc(attendeesTable.name));
  const responses = await db
    .select()
    .from(meetingResponsesTable)
    .where(eq(meetingResponsesTable.meetingId, id));
  const byAttendee = new Map(responses.map((r) => [r.attendeeId, r.status]));

  res.json(
    members.map((a) => ({
      attendeeId: a.attendeeId,
      attendeeName: a.attendeeName,
      attendeeCompany: a.attendeeCompany,
      status: byAttendee.get(a.attendeeId) ?? "no_response",
    })),
  );
});

export default router;
