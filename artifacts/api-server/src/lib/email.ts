import { logger } from "./logger";

export interface EmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  attachments?: Array<{
    filename: string;
    content: string | Buffer;
    contentType?: string;
  }>;
}

export type EmailDeliveryResult =
  | { sent: true }
  | { sent: false; reason: "email_unavailable" };

type EmailProvider = "smtp" | "graph";

// One sender mailbox is shared by all app emails. Keep its requests below the
// Exchange Online per-mailbox rate, including simultaneous requests from the UI.
const GRAPH_SEND_INTERVAL_MS = 3_000;
// Do not hold an HTTP request (or a database transaction) open through a long
// provider backoff. Batch callers can use the reported delay to resume later.
const GRAPH_MAX_INLINE_WAIT_MS = 10_000;
let nextGraphSendAt = 0;
let graphSendQueue: Promise<void> = Promise.resolve();

export class GraphRateLimitError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(`Microsoft Graph is throttling email; retry after ${retryAfterSeconds} seconds`);
    this.name = "GraphRateLimitError";
  }
}

function graphRetryAfterSeconds(header: string | null): number {
  if (header) {
    const seconds = Number(header);
    const parsed = Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000;
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(1, Math.ceil(parsed));
  }
  return 30;
}

async function sendGraphWithPacing(opts: EmailOptions): Promise<void> {
  const send = graphSendQueue.then(async () => {
    const waitMs = Math.max(0, nextGraphSendAt - Date.now());
    if (waitMs > GRAPH_MAX_INLINE_WAIT_MS) {
      throw new GraphRateLimitError(Math.ceil(waitMs / 1000));
    }
    if (waitMs) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    try {
      await sendWithGraph(opts);
    } finally {
      nextGraphSendAt = Math.max(nextGraphSendAt, Date.now() + GRAPH_SEND_INTERVAL_MS);
    }
  });
  graphSendQueue = send.then(() => undefined, () => undefined);
  return send;
}

function getEmailProvider(): EmailProvider {
  return process.env.EMAIL_PROVIDER === "graph" ? "graph" : "smtp";
}

function isGraphConfigured(): boolean {
  const { GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, GRAPH_SENDER_EMAIL } = process.env;
  return Boolean(GRAPH_TENANT_ID && GRAPH_CLIENT_ID && GRAPH_CLIENT_SECRET && GRAPH_SENDER_EMAIL);
}

function isSmtpConfiguredInternal(): boolean {
  const { SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
  return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS && SMTP_FROM);
}

export function isEmailConfigured(): boolean {
  return getEmailProvider() === "graph" ? isGraphConfigured() : isSmtpConfiguredInternal();
}

// Kept as a compatibility alias for callers that still use the old name.
export const isSmtpConfigured = isEmailConfigured;

let graphAccessToken: { value: string; expiresAt: number } | null = null;

async function getGraphAccessToken(): Promise<string> {
  const { GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET } = process.env;
  if (!GRAPH_TENANT_ID || !GRAPH_CLIENT_ID || !GRAPH_CLIENT_SECRET) {
    throw new Error("Microsoft Graph email configuration is incomplete");
  }

  if (graphAccessToken && graphAccessToken.expiresAt > Date.now() + 60_000) {
    return graphAccessToken.value;
  }

  const tokenResponse = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(GRAPH_TENANT_ID)}/oauth2/v2.0/token`,
    {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: GRAPH_CLIENT_ID,
        client_secret: GRAPH_CLIENT_SECRET,
        scope: "https://graph.microsoft.com/.default",
        grant_type: "client_credentials",
      }),
    },
  );

  if (!tokenResponse.ok) {
    graphAccessToken = null;
    throw new Error(`Microsoft Graph token request failed with status ${tokenResponse.status}`);
  }

  const token = (await tokenResponse.json()) as {
    access_token?: unknown;
    expires_in?: unknown;
  };
  if (typeof token.access_token !== "string" || typeof token.expires_in !== "number") {
    graphAccessToken = null;
    throw new Error("Microsoft Graph token response was invalid");
  }

  graphAccessToken = {
    value: token.access_token,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
  return token.access_token;
}

async function sendWithGraph(opts: EmailOptions): Promise<void> {
  const { GRAPH_SENDER_EMAIL } = process.env;
  if (!GRAPH_SENDER_EMAIL) throw new Error("GRAPH_SENDER_EMAIL is not configured");

  const attachments = opts.attachments?.map((attachment) => ({
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: attachment.filename,
    contentType: attachment.contentType ?? "application/octet-stream",
    contentBytes: Buffer.isBuffer(attachment.content)
      ? attachment.content.toString("base64")
      : Buffer.from(attachment.content, "utf8").toString("base64"),
  }));

  const response = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(GRAPH_SENDER_EMAIL)}/sendMail`,
    {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${await getGraphAccessToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          subject: opts.subject,
          body: { contentType: "HTML", content: opts.html },
          toRecipients: (Array.isArray(opts.to) ? opts.to : [opts.to]).map((address) => ({
            emailAddress: { address },
          })),
          ...(attachments?.length ? { attachments } : {}),
        },
        saveToSentItems: false,
      }),
    },
  );

  if (!response.ok) {
    if (response.status === 429) {
      const retryAfterSeconds = graphRetryAfterSeconds(response.headers.get("Retry-After"));
      nextGraphSendAt = Math.max(nextGraphSendAt, Date.now() + retryAfterSeconds * 1000);
      throw new GraphRateLimitError(retryAfterSeconds);
    }
    graphAccessToken = null;
    throw new Error(`Microsoft Graph sendMail failed with status ${response.status}`);
  }
}

/**
 * Single email-sending function. The provider is selected with EMAIL_PROVIDER.
 */
export async function sendEmail(opts: EmailOptions): Promise<EmailDeliveryResult> {
  if (getEmailProvider() === "graph") {
    if (!isGraphConfigured()) {
      logger.warn({ to: opts.to, subject: opts.subject }, "Microsoft Graph email is not configured — email suppressed");
      return { sent: false, reason: "email_unavailable" };
    }

    await sendGraphWithPacing(opts);
    logger.info({ to: opts.to, subject: opts.subject }, "Email sent");
    return { sent: true };
  }

  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;

  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !SMTP_FROM) {
    logger.warn(
      { to: opts.to, subject: opts.subject },
      "SMTP not configured — email suppressed",
    );
    return { sent: false, reason: "email_unavailable" };
  }

  try {
    const nodemailer = await import("nodemailer");
    const transporter = nodemailer.default.createTransport({
      host: SMTP_HOST,
      port: parseInt(SMTP_PORT ?? "587", 10),
      secure: parseInt(SMTP_PORT ?? "587", 10) === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });

    await transporter.sendMail({
      from: SMTP_FROM,
      to: Array.isArray(opts.to) ? opts.to.join(", ") : opts.to,
      subject: opts.subject,
      html: opts.html,
      attachments: opts.attachments,
    });

    logger.info({ to: opts.to, subject: opts.subject }, "Email sent");
    return { sent: true };
  } catch (err) {
    logger.error({ err, to: opts.to, subject: opts.subject }, "Failed to send email");
    throw err;
  }
}

export function buildMagicLinkEmail(link: string, name: string): string {
  return `
    <p>Hi ${name},</p>
    <p>Click the link below to sign in to Kinetics Group Innovation Hubs. This link expires in 1 hour.</p>
    <p><a href="${link}" style="background:#1a56db;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;">Sign in</a></p>
    <p>If you did not request this, you can safely ignore this email.</p>
  `;
}

export function buildMeetingInvitationEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  meetingLink: string,
  rsvpLink: string,
): string {
  return `
    <p>Hi ${attendeeName},</p>
    <p>You have been invited to the <strong>${circleName}</strong> meeting on <strong>${meetingDate}</strong>.</p>
    <p>Please let us know whether you can attend. Your response will be saved directly in the Hubs app.</p>
    <p><a href="${rsvpLink}" style="background:#166534;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;">RSVP to this meeting</a></p>
    <p><a href="${meetingLink}">Sign in to view the meeting details and agenda</a></p>
    <p>A calendar file is attached for adding the meeting to your calendar.</p>
  `;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function buildOneOffInvitationEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  eventFocus: string | null,
  eventNotes: string | null,
  customBody: string | null,
  rsvpLink: string,
): string {
  const eventDetails = [
    eventFocus?.trim()
      ? `<p><strong>Event focus:</strong> ${escapeHtml(eventFocus.trim())}</p>`
      : "",
    eventNotes?.trim()
      ? `<p><strong>Event notes:</strong><br />${escapeHtml(eventNotes.trim()).replaceAll("\n", "<br />")}</p>`
      : "",
  ].join("");
  const message = customBody?.trim()
    ? `<p>${escapeHtml(customBody).replaceAll("\n", "<br />")}</p>`
    : "";

  return `
    <p>Hi ${escapeHtml(attendeeName)},</p>
    <p>You are invited to <strong>${escapeHtml(circleName)}</strong> on <strong>${escapeHtml(meetingDate)}</strong>.</p>
    ${eventDetails ? `<p><strong>Event details</strong></p>${eventDetails}` : ""}
    ${message}
    <p>Your invitation document and calendar invite are attached.</p>
    <p>Please let us know whether you can attend:</p>
    <p><a href="${rsvpLink}" style="background:#1a56db;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;">RSVP to this event</a></p>
  `;
}

export function buildReminderEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  openGoals: Array<{ timeframe: string; status: string; comments: string | null }>,
): string {
  const goalRows = openGoals
    .map(
      (g) => `<tr>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${g.timeframe}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${g.status}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${g.comments ?? ""}</td>
    </tr>`,
    )
    .join("");

  return `
    <p>Hi ${attendeeName},</p>
    <p>Your upcoming <strong>${circleName}</strong> meeting is on <strong>${meetingDate}</strong>.</p>
    <p>Here are your open goals to review:</p>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr style="background:#f3f4f6">
          <th style="padding:8px;text-align:left">Timeframe</th>
          <th style="padding:8px;text-align:left">Status</th>
          <th style="padding:8px;text-align:left">Comments</th>
        </tr>
      </thead>
      <tbody>${goalRows}</tbody>
    </table>
    <p>See you there!</p>
  `;
}

export interface AgendaSummaryItem {
  position: number;
  title: string;
  durationMinutes: number | null;
  presenter: string | null;
  description: string | null;
}

const MEETING_TIME_ZONE = "Pacific/Auckland";

/**
 * Meeting dates entered by admins do not include an offset. Interpret those
 * wall-clock values in New Zealand rather than in the API server's timezone.
 * Explicitly offset timestamps are already unambiguous and are preserved.
 */
function parseMeetingDate(dateIso: string): Date | null {
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(dateIso)) {
    const parsed = new Date(dateIso);
    return isNaN(parsed.getTime()) ? null : parsed;
  }

  const match = dateIso.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (!match) return null;

  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  const desiredWallClock = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: MEETING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  // Refine the UTC guess until formatting it in Auckland produces the desired
  // wall-clock value. This automatically accounts for NZST and NZDT.
  let utcGuess = desiredWallClock;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(new Date(utcGuess))
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]),
    );
    const observedWallClock = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const correction = desiredWallClock - observedWallClock;
    utcGuess += correction;
    if (correction === 0) break;
  }

  const parsed = new Date(utcGuess);
  return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Build an .ics calendar event for a meeting. Returns the raw ICS string, or
 * null if the date could not be parsed (caller should skip the attachment).
 */
export async function buildMeetingIcs(opts: {
  meetingId: number;
  circleName: string;
  dateIso: string;
  durationMinutes?: number;
  agenda: AgendaSummaryItem[];
  /**
   * iCalendar METHOD (e.g. "REQUEST"). When set, the event is emitted as a
   * scheduling message so compliant calendars treat it as an invite/update
   * rather than a plain published event.
   */
  method?: string;
  /**
   * iCalendar SEQUENCE. Must strictly increase across updates to the same UID
   * so calendars supersede the existing event instead of ignoring the change.
   */
  sequence?: number;
}): Promise<string | null> {
  const start = parseMeetingDate(opts.dateIso);
  if (!start) return null;

  const durationMinutes = Number.isInteger(opts.durationMinutes) && opts.durationMinutes! > 0
    ? opts.durationMinutes!
    : 60;

  const agendaLines = opts.agenda
    .map((a) => {
      const bits = [`${a.position}. ${a.title}`];
      if (a.durationMinutes) bits.push(`(${a.durationMinutes} min)`);
      if (a.presenter) bits.push(`— ${a.presenter}`);
      let line = bits.join(" ");
      if (a.description) line += `\n   ${a.description}`;
      return line;
    })
    .join("\n");

  const description = agendaLines
    ? `Agenda:\n${agendaLines}`
    : "Agenda to be confirmed.";

  const ics = await import("ics");
  return new Promise<string | null>((resolve) => {
    ics.createEvent(
      {
        uid: `meeting-${opts.meetingId}@ai-innovation-circle`,
        title: `${opts.circleName} Meeting`,
        start: [
          start.getUTCFullYear(),
          start.getUTCMonth() + 1,
          start.getUTCDate(),
          start.getUTCHours(),
          start.getUTCMinutes(),
        ],
        startInputType: "utc",
        duration: { minutes: durationMinutes },
        description,
        ...(opts.method ? { method: opts.method } : {}),
        ...(opts.sequence !== undefined ? { sequence: opts.sequence } : {}),
      },
      (err, value) => {
        if (err || !value) {
          logger.error({ err, meetingId: opts.meetingId }, "Failed to build ICS event");
          resolve(null);
          return;
        }
        resolve(value);
      },
    );
  });
}

export function buildRsvpConfirmationEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  agenda: AgendaSummaryItem[],
): string {
  const agendaRows = agenda
    .map(
      (a) => `<tr>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.position}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.title}${a.description ? `<br/><span style="color:#6b7280;font-size:12px">${a.description}</span>` : ""}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.durationMinutes ? `${a.durationMinutes} min` : ""}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.presenter ?? ""}</td>
    </tr>`,
    )
    .join("");

  const agendaSection = agenda.length
    ? `<p>Here's what we'll cover:</p>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr style="background:#f3f4f6">
          <th style="padding:8px;text-align:left">#</th>
          <th style="padding:8px;text-align:left">Topic</th>
          <th style="padding:8px;text-align:left">Time</th>
          <th style="padding:8px;text-align:left">Presenter</th>
        </tr>
      </thead>
      <tbody>${agendaRows}</tbody>
    </table>`
    : `<p>The agenda will be shared soon.</p>`;

  return `
    <p>Hi ${attendeeName},</p>
    <p>You're confirmed for the <strong>${circleName}</strong> meeting on <strong>${meetingDate}</strong>.</p>
    <p>We've attached a calendar invite so you can add it to your calendar.</p>
    ${agendaSection}
    <p>See you there!</p>
  `;
}

export function buildMeetingRescheduledEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  agenda: AgendaSummaryItem[],
): string {
  const agendaRows = agenda
    .map(
      (a) => `<tr>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.position}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.title}${a.description ? `<br/><span style="color:#6b7280;font-size:12px">${a.description}</span>` : ""}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.durationMinutes ? `${a.durationMinutes} min` : ""}</td>
      <td style="padding:8px;border-bottom:1px solid #e5e7eb">${a.presenter ?? ""}</td>
    </tr>`,
    )
    .join("");

  const agendaSection = agenda.length
    ? `<p>Here's what we'll cover:</p>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr style="background:#f3f4f6">
          <th style="padding:8px;text-align:left">#</th>
          <th style="padding:8px;text-align:left">Topic</th>
          <th style="padding:8px;text-align:left">Time</th>
          <th style="padding:8px;text-align:left">Presenter</th>
        </tr>
      </thead>
      <tbody>${agendaRows}</tbody>
    </table>`
    : `<p>The agenda will be shared soon.</p>`;

  return `
    <p>Hi ${attendeeName},</p>
    <p>The <strong>${circleName}</strong> meeting has been <strong>rescheduled</strong>. It will now take place on <strong>${meetingDate}</strong>.</p>
    <p>We've attached an updated calendar invite — your existing calendar entry will be updated automatically.</p>
    ${agendaSection}
    <p>See you there!</p>
  `;
}

export function buildSurveyEmail(
  attendeeName: string,
  circleName: string,
  surveyLink: string,
  questions: string[],
): string {
  const qList = questions.map((q, i) => `<li>${i + 1}. ${q}</li>`).join("");
  return `
    <p>Hi ${attendeeName},</p>
    <p>Thank you for attending the <strong>${circleName}</strong> meeting. Please take a moment to share your feedback.</p>
    <ul>${qList}</ul>
    <p><a href="${surveyLink}" style="background:#1a56db;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;">Complete Survey</a></p>
  `;
}
