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

function escapeHtmlWithBreaks(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, "<br />");
}

function getSafeHttpUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

export interface KineticsEmailLayoutOptions {
  title: string;
  preheader?: string;
  bodyHtml: string;
  footerNote?: string;
}

/**
 * Reusable Outlook-safe table-based email layout branded for Kinetics Group
 * Innovation Hubs. Uses inline styles and MSO conditional wrappers for reliable
 * rendering across Outlook desktop, Outlook web, Gmail, and Apple Mail.
 */
export function renderKineticsEmailLayout(opts: KineticsEmailLayoutOptions): string {
  const safeTitle = escapeHtml(opts.title);
  const preheaderHtml = opts.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;font-size:1px;line-height:1px;">${escapeHtml(opts.preheader)}</div>`
    : "";
  const footerText = opts.footerNote
    ? escapeHtml(opts.footerNote)
    : "Sent by Kinetics Group Innovation Hubs.";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  ${preheaderHtml}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f7f5;margin:0;padding:0;width:100%;">
    <tr>
      <td align="center" style="padding:28px 16px;">
        <!--[if mso]>
        <table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td>
        <![endif]-->
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #dfe6e1;border-radius:8px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td style="background-color:#84cc16;height:4px;line-height:4px;font-size:4px;">&nbsp;</td>
          </tr>
          <tr>
            <td style="background-color:#14532d;padding:22px 32px;">
              <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#bef264;line-height:1.4;">Kinetics Group</div>
              <div style="font-size:20px;font-weight:700;color:#ffffff;line-height:1.3;margin-top:2px;">Innovation Hubs</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1f2937;">
              ${opts.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background-color:#f8faf9;border-top:1px solid #e5eae7;padding:18px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#6b7280;">
              ${footerText}
            </td>
          </tr>
        </table>
        <!--[if mso]>
            </td>
          </tr>
        </table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export interface ReminderEmailOptions {
  appUrl?: string | null;
  agenda?: AgendaSummaryItem[];
  hasCalendarInvite?: boolean;
  durationMinutes?: number | null;
}

function getGoalStatusBadgeStyle(status: string): { bg: string; color: string; border: string } {
  switch (status.trim().toLowerCase()) {
    case "in progress":
      return { bg: "#fef3c7", color: "#92400e", border: "#fde68a" };
    case "new":
      return { bg: "#dcfce7", color: "#166534", border: "#bbf7d0" };
    case "not started":
      return { bg: "#f3f4f6", color: "#374151", border: "#e5e7eb" };
    default:
      return { bg: "#f3f4f6", color: "#374151", border: "#e5e7eb" };
  }
}

export function buildReminderEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  openGoals: Array<{ timeframe: string; status: string; comments: string | null }>,
  options: ReminderEmailOptions = {},
): string {
  const formattedDate = formatMeetingDateNz(meetingDate);
  const safeAttendeeName = escapeHtml(attendeeName);
  const safeCircleName = escapeHtml(circleName);
  const safeFormattedDate = escapeHtml(formattedDate);
  const safeAppUrl = getSafeHttpUrl(options.appUrl);
  const agenda = options.agenda ?? [];

  const durationSuffix =
    options.durationMinutes && options.durationMinutes > 0 && formattedDate !== "To be confirmed"
      ? ` &middot; ${options.durationMinutes} min`
      : "";

  const calendarNoteHtml = options.hasCalendarInvite
    ? `<p style="margin:10px 0 0 0;font-size:13px;line-height:1.5;color:#166534;">A calendar invite (meeting.ics) is attached to this email.</p>`
    : "";

  const meetingCardHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 24px 0;background-color:#f0f7f2;border:1px solid #d7e6dc;border-left:4px solid #186d37;border-radius:6px;">
      <tr>
        <td style="padding:16px 20px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#166534;margin-bottom:6px;">Upcoming Meeting</div>
          <div style="font-size:17px;font-weight:700;color:#111827;line-height:1.35;">${safeCircleName}</div>
          <div style="font-size:14px;color:#374151;line-height:1.5;margin-top:4px;">${safeFormattedDate}${durationSuffix}</div>
          ${calendarNoteHtml}
        </td>
      </tr>
    </table>`;

  const goalsSectionHtml = openGoals.length > 0
    ? `
      <h2 style="margin:0 0 10px 0;font-size:15px;font-weight:700;color:#111827;">Your open goals</h2>
      <p style="margin:0 0 12px 0;font-size:14px;color:#4b5563;">Here are your current open goals to review ahead of the session:</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;margin-bottom:24px;border:1px solid #e5e7eb;border-radius:6px;">
        <thead>
          <tr style="background-color:#f8faf9;">
            <th align="left" style="padding:10px 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:#4b5563;border-bottom:1px solid #e5e7eb;">Timeframe</th>
            <th align="left" style="padding:10px 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:#4b5563;border-bottom:1px solid #e5e7eb;">Status</th>
            <th align="left" style="padding:10px 12px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:#4b5563;border-bottom:1px solid #e5e7eb;">Comments</th>
          </tr>
        </thead>
        <tbody>
          ${openGoals
            .map((goal, index) => {
              const badge = getGoalStatusBadgeStyle(goal.status);
              const borderBottom = index < openGoals.length - 1 ? "border-bottom:1px solid #e5e7eb;" : "";
              const commentsHtml = goal.comments?.trim()
                ? escapeHtmlWithBreaks(goal.comments.trim())
                : `<span style="color:#9ca3af;">&mdash;</span>`;
              return `<tr>
                <td valign="top" style="padding:11px 12px;${borderBottom}font-size:14px;font-weight:600;color:#111827;white-space:nowrap;">${escapeHtml(goal.timeframe)}</td>
                <td valign="top" style="padding:11px 12px;${borderBottom}white-space:nowrap;">
                  <span style="display:inline-block;padding:2px 9px;font-size:12px;font-weight:600;line-height:1.4;border-radius:999px;background-color:${badge.bg};color:${badge.color};border:1px solid ${badge.border};">${escapeHtml(goal.status)}</span>
                </td>
                <td valign="top" style="padding:11px 12px;${borderBottom}font-size:14px;color:#374151;line-height:1.5;">${commentsHtml}</td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>`
    : `
      <h2 style="margin:0 0 10px 0;font-size:15px;font-weight:700;color:#111827;">Your open goals</h2>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;">
        <tr>
          <td style="padding:14px 16px;font-size:14px;line-height:1.55;color:#4b5563;">
            You don&rsquo;t have any open goals recorded right now. Before we meet, take a moment to think about what you&rsquo;d like to focus on next &mdash; you can add or update goals anytime in the Hubs app.
          </td>
        </tr>
      </table>`;

  const agendaSectionHtml = agenda.length > 0
    ? `
      <h2 style="margin:0 0 10px 0;font-size:15px;font-weight:700;color:#111827;">Agenda preview</h2>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;margin-bottom:24px;border:1px solid #e5e7eb;border-radius:6px;">
        <tbody>
          ${agenda
            .map((item, index) => {
              const borderBottom = index < agenda.length - 1 ? "border-bottom:1px solid #e5e7eb;" : "";
              const metaParts: string[] = [];
              if (item.durationMinutes) metaParts.push(`${item.durationMinutes} min`);
              if (item.presenter?.trim()) metaParts.push(escapeHtml(item.presenter.trim()));
              const metaHtml = metaParts.length > 0
                ? `<div style="font-size:12px;color:#6b7280;margin-top:2px;">${metaParts.join(" &middot; ")}</div>`
                : "";
              const descriptionHtml = item.description?.trim()
                ? `<div style="font-size:13px;color:#4b5563;margin-top:4px;line-height:1.45;">${escapeHtmlWithBreaks(item.description.trim())}</div>`
                : "";
              return `<tr>
                <td valign="top" width="28" style="padding:10px 8px 10px 12px;${borderBottom}font-size:13px;font-weight:700;color:#186d37;">${item.position}.</td>
                <td valign="top" style="padding:10px 12px 10px 4px;${borderBottom}">
                  <div style="font-size:14px;font-weight:600;color:#111827;line-height:1.4;">${escapeHtml(item.title)}</div>
                  ${metaHtml}
                  ${descriptionHtml}
                </td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>`
    : "";

  const ctaSectionHtml = safeAppUrl
    ? `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 22px 0;">
        <tr>
          <td align="center" bgcolor="#186d37" style="border-radius:6px;background-color:#186d37;">
            <a href="${escapeHtml(safeAppUrl)}" target="_blank" style="display:inline-block;padding:12px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">Open Innovation Hubs</a>
          </td>
        </tr>
      </table>`
    : "";

  const bodyHtml = `
    <p style="margin:0 0 12px 0;">Hi ${safeAttendeeName},</p>
    <p style="margin:0;">This is a reminder for your upcoming <strong>${safeCircleName}</strong> session.</p>
    ${meetingCardHtml}
    ${goalsSectionHtml}
    ${agendaSectionHtml}
    ${ctaSectionHtml}
    <p style="margin:0;color:#374151;">See you there!</p>`;

  return renderKineticsEmailLayout({
    title: `Upcoming ${circleName} Meeting Reminder`,
    preheader: `${circleName} meeting on ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this reminder as a member of ${circleName} on Kinetics Group Innovation Hubs.`,
  });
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
 * Format an ISO or admin-entered meeting date string into a human-readable
 * New Zealand date and time (e.g. "Thursday, 17 December 2026 at 9:00 am NZDT").
 * Falls back cleanly when a date is TBD or unparseable.
 */
export function formatMeetingDateNz(dateIso: string): string {
  const trimmed = dateIso.trim();
  if (!trimmed || /^tbd$/i.test(trimmed)) {
    return "To be confirmed";
  }

  const parsed = parseMeetingDate(trimmed);
  if (!parsed) {
    return trimmed;
  }

  const hasTime = /T\d{2}:\d{2}/.test(trimmed);
  const formatter = new Intl.DateTimeFormat("en-NZ", {
    timeZone: MEETING_TIME_ZONE,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    ...(hasTime
      ? {
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
          timeZoneName: "short",
        }
      : {}),
  });

  // Normalize non-breaking/narrow spaces from ICU formatting to regular ASCII spaces
  // so output is consistent across email clients and tests.
  return formatter.format(parsed).replace(/[\u00a0\u202f]/g, " ");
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
