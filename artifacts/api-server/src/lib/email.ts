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

export type HubBrand = "kinetics" | "kambium";

export function normalizeHubBrand(value: string | null | undefined): HubBrand {
  return value === "kambium" ? "kambium" : "kinetics";
}

interface EmailBrandTheme {
  brand: HubBrand;
  orgName: string;
  productName: string;
  fullName: string;
  canvasBg: string;
  canvasGradient: string;
  cardBorder: string;
  cardShadow: string;
  topBarBg: string;
  topBarGradient: string;
  headerBg: string;
  headerGradient: string;
  pillBg: string;
  pillBorder: string;
  pillColor: string;
  footerBg: string;
  footerBorder: string;
  accentText: string;
  panelBg: string;
  panelGradient: string;
  panelBorder: string;
  panelLeftBarBg: string;
  panelLeftBarGradient: string;
  panelShadow: string;
  ctaBg: string;
  ctaGradient: string;
  ctaBorder: string;
  ctaShadow: string;
  subtleCardBg: string;
  subtleCardBorder: string;
  tableHeaderBg: string;
  tableDivider: string;
}

const EMAIL_BRAND_THEMES: Record<HubBrand, EmailBrandTheme> = {
  kinetics: {
    brand: "kinetics",
    orgName: "Kinetics Group",
    productName: "Innovation Hubs",
    fullName: "Kinetics Group Innovation Hubs",
    canvasBg: "#eaf0ec",
    canvasGradient: "linear-gradient(155deg,#e3ece6 0%,#edf3f6 52%,#e5efe9 100%)",
    cardBorder: "#d5e2da",
    cardShadow: "0 20px 44px -16px rgba(15,42,26,0.16),0 2px 8px rgba(15,42,26,0.06)",
    topBarBg: "#84cc16",
    topBarGradient: "linear-gradient(90deg,#84cc16 0%,#bef264 55%,#4ade80 100%)",
    headerBg: "#14532d",
    headerGradient: "linear-gradient(135deg,#0d381e 0%,#14532d 55%,#1b6b3a 100%)",
    pillBg: "#1e6639",
    pillBorder: "rgba(190,242,100,0.28)",
    pillColor: "#d9f99d",
    footerBg: "#f4f8f5",
    footerBorder: "#e2ebe5",
    accentText: "#15803d",
    panelBg: "#f1f8f4",
    panelGradient: "linear-gradient(135deg,rgba(240,249,244,0.96) 0%,rgba(235,245,249,0.9) 100%)",
    panelBorder: "#cce0d3",
    panelLeftBarBg: "#186d37",
    panelLeftBarGradient: "linear-gradient(180deg,#22c55e 0%,#15803d 100%)",
    panelShadow: "inset 0 1px 0 rgba(255,255,255,0.9),0 6px 18px -10px rgba(20,83,45,0.18)",
    ctaBg: "#166534",
    ctaGradient: "linear-gradient(135deg,#15803d 0%,#166534 100%)",
    ctaBorder: "#15803d",
    ctaShadow: "0 8px 20px -6px rgba(20,83,45,0.45)",
    subtleCardBg: "#fbfdfb",
    subtleCardBorder: "#dde7e1",
    tableHeaderBg: "#f2f7f4",
    tableDivider: "#e7efea",
  },
  kambium: {
    brand: "kambium",
    orgName: "Kambium",
    productName: "Innovation Hubs",
    fullName: "Kambium Innovation Hubs",
    canvasBg: "#edf2f7",
    canvasGradient: "linear-gradient(155deg,#e6eef6 0%,#f0f5fa 52%,#e9f0f7 100%)",
    cardBorder: "#d2dfec",
    cardShadow: "0 20px 44px -16px rgba(7,55,114,0.18),0 2px 8px rgba(7,55,114,0.06)",
    topBarBg: "#f4801f",
    topBarGradient: "linear-gradient(90deg,#f4801f 0%,#ff9f43 55%,#2ea3f2 100%)",
    headerBg: "#073772",
    headerGradient: "linear-gradient(135deg,#062247 0%,#073772 58%,#0b4a96 100%)",
    pillBg: "#0f4a8c",
    pillBorder: "rgba(244,128,31,0.45)",
    pillColor: "#ffd2a6",
    footerBg: "#f4f7fb",
    footerBorder: "#dfe8f2",
    accentText: "#073772",
    panelBg: "#f2f7fc",
    panelGradient: "linear-gradient(135deg,rgba(242,247,252,0.96) 0%,rgba(255,247,240,0.88) 100%)",
    panelBorder: "#c9dceb",
    panelLeftBarBg: "#f4801f",
    panelLeftBarGradient: "linear-gradient(180deg,#f58220 0%,#0071b5 100%)",
    panelShadow: "inset 0 1px 0 rgba(255,255,255,0.9),0 6px 18px -10px rgba(7,55,114,0.18)",
    ctaBg: "#f4801f",
    ctaGradient: "linear-gradient(135deg,#f58220 0%,#d96b0c 100%)",
    ctaBorder: "#d96b0c",
    ctaShadow: "0 8px 20px -6px rgba(244,128,31,0.42)",
    subtleCardBg: "#fafcfe",
    subtleCardBorder: "#dce6f1",
    tableHeaderBg: "#f1f6fb",
    tableDivider: "#e5eef6",
  },
};

function getEmailBrandTheme(brand?: string | null): EmailBrandTheme {
  return EMAIL_BRAND_THEMES[normalizeHubBrand(brand)];
}

function renderEmailSpacer(height: number): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="${height}" style="height:${height}px;line-height:${height}px;font-size:1px;">&nbsp;</td></tr></table>`;
}

function renderEmailCtaButton(href: string, label: string, theme: EmailBrandTheme, widthPx = 220): string {
  const safeHref = escapeHtml(href);
  const safeLabel = escapeHtml(label);
  return `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td align="left">
            <!--[if mso]>
            <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${safeHref}" style="height:44px;v-text-anchor:middle;width:${widthPx}px;" arcsize="23%" strokecolor="${theme.ctaBorder}" fillcolor="${theme.ctaBg}">
              <w:anchorlock/>
              <center style="color:#ffffff;font-family:'Segoe UI',Arial,sans-serif;font-size:14px;font-weight:bold;">${safeLabel}</center>
            </v:roundrect>
            <![endif]-->
            <!--[if !mso]><!-- -->
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" bgcolor="${theme.ctaBg}" style="border-radius:10px;background-color:${theme.ctaBg};background-image:${theme.ctaGradient};border:1px solid ${theme.ctaBorder};box-shadow:${theme.ctaShadow};">
                  <a class="kinetics-cta" href="${safeHref}" target="_blank" style="display:inline-block;padding:12px 26px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:600;line-height:1.2;color:#ffffff !important;text-decoration:none !important;white-space:nowrap;border-radius:10px;"><span style="color:#ffffff !important;text-decoration:none !important;">${safeLabel}</span></a>
                </td>
              </tr>
            </table>
            <!--<![endif]-->
          </td>
        </tr>
      </table>`;
}

export function buildMagicLinkEmail(link: string, name: string, brand?: HubBrand): string {
  const theme = getEmailBrandTheme(brand);
  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(name)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;">Click the button below to sign in to <strong style="color:#0f172a;">${escapeHtml(theme.fullName)}</strong>. This link expires in 1 hour.</td></tr>
    </table>
    ${renderEmailSpacer(20)}
    ${renderEmailCtaButton(link, "Sign in", theme, 160)}
    ${renderEmailSpacer(20)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:13px;line-height:1.55;color:#64748b;">If you did not request this, you can safely ignore this email.</td></tr>
    </table>`;
  return renderKineticsEmailLayout({
    title: `Sign in to ${theme.fullName}`,
    preheader: `Your ${theme.fullName} sign-in link`,
    bodyHtml,
    brand: theme.brand,
  });
}

export function buildMeetingInvitationEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  meetingLink: string,
  rsvpLink: string,
  brand?: HubBrand,
): string {
  const theme = getEmailBrandTheme(brand);
  const formattedDate = formatMeetingDateNz(meetingDate);
  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(attendeeName)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;">You have been invited to the <strong style="color:#0f172a;">${escapeHtml(circleName)}</strong> meeting on <strong style="color:#0f172a;">${escapeHtml(formattedDate)}</strong>.</td></tr>
    </table>
    ${renderEmailSpacer(16)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;">Please let us know whether you can attend. Your response will be saved directly in the Hubs app.</td></tr>
    </table>
    ${renderEmailSpacer(20)}
    ${renderEmailCtaButton(rsvpLink, "RSVP to this meeting", theme, 210)}
    ${renderEmailSpacer(16)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;padding-bottom:8px;"><a href="${escapeHtml(meetingLink)}" style="color:${theme.accentText};font-weight:600;text-decoration:underline;">Sign in to view the meeting details and agenda</a></td></tr>
      <tr><td style="font-size:13px;line-height:1.55;color:#64748b;">A calendar file is attached for adding the meeting to your calendar.</td></tr>
    </table>`;
  return renderKineticsEmailLayout({
    title: `You're invited: ${circleName} meeting`,
    preheader: `Invitation to ${circleName} on ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this invitation for ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
  });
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
  brand?: HubBrand,
): string {
  const theme = getEmailBrandTheme(brand);
  const formattedDate = formatMeetingDateNz(meetingDate);
  const eventDetails = [
    eventFocus?.trim()
      ? `<tr><td style="font-size:14px;line-height:1.55;color:#334155;padding-bottom:6px;"><strong style="color:#0f172a;">Event focus:</strong> ${escapeHtml(eventFocus.trim())}</td></tr>`
      : "",
    eventNotes?.trim()
      ? `<tr><td style="font-size:14px;line-height:1.55;color:#334155;"><strong style="color:#0f172a;">Event notes:</strong><br />${escapeHtml(eventNotes.trim()).replaceAll("\n", "<br />")}</td></tr>`
      : "",
  ].join("");
  const message = customBody?.trim()
    ? `${renderEmailSpacer(16)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:14px;line-height:1.6;color:#334155;">${escapeHtml(customBody).replaceAll("\n", "<br />")}</td></tr></table>`
    : "";

  const detailsPanel = eventDetails
    ? `${renderEmailSpacer(18)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.panelBg}" style="width:100%;background-color:${theme.panelBg};background-image:${theme.panelGradient};border:1px solid ${theme.panelBorder};border-radius:12px;border-collapse:separate;box-shadow:${theme.panelShadow};">
        <tr>
          <td width="4" bgcolor="${theme.panelLeftBarBg}" style="width:4px;background-color:${theme.panelLeftBarBg};background-image:${theme.panelLeftBarGradient};border-radius:12px 0 0 12px;font-size:1px;line-height:1px;">&nbsp;</td>
          <td style="padding:16px 20px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr><td style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${theme.accentText};padding-bottom:6px;">Event Details</td></tr>
              ${eventDetails}
            </table>
          </td>
        </tr>
      </table>`
    : "";

  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(attendeeName)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;">You are invited to <strong style="color:#0f172a;">${escapeHtml(circleName)}</strong> on <strong style="color:#0f172a;">${escapeHtml(formattedDate)}</strong>.</td></tr>
    </table>
    ${detailsPanel}
    ${message}
    ${renderEmailSpacer(18)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;padding-bottom:6px;">Your invitation document and calendar invite are attached.</td></tr>
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;">Please let us know whether you can attend:</td></tr>
    </table>
    ${renderEmailSpacer(18)}
    ${renderEmailCtaButton(rsvpLink, "RSVP to this event", theme, 200)}`;

  return renderKineticsEmailLayout({
    title: `Invitation: ${circleName}`,
    preheader: `You are invited to ${circleName} on ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this invitation for ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
  });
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
  brand?: HubBrand;
}

/**
 * Reusable Outlook-safe table-based email layout branded for Kinetics Group or
 * Kambium Innovation Hubs. Uses inline styles and MSO conditional wrappers for
 * reliable rendering across Outlook desktop, Outlook web, Gmail, and Apple Mail.
 */
export function renderKineticsEmailLayout(opts: KineticsEmailLayoutOptions): string {
  const theme = getEmailBrandTheme(opts.brand);
  const safeTitle = escapeHtml(opts.title);
  const preheaderHtml = opts.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;font-size:1px;line-height:1px;">${escapeHtml(opts.preheader)}</div>`
    : "";
  const footerText = opts.footerNote
    ? escapeHtml(opts.footerNote)
    : `Sent by ${theme.fullName}.`;

  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <title>${safeTitle}</title>
  <!--[if mso]>
  <noscript>
    <xml>
      <o:OfficeDocumentSettings>
        <o:PixelsPerInch>96</o:PixelsPerInch>
      </o:OfficeDocumentSettings>
    </xml>
  </noscript>
  <![endif]-->
  <style>
    a.kinetics-cta,
    a.kinetics-cta:link,
    a.kinetics-cta:visited,
    a.kinetics-cta:hover,
    a.kinetics-cta:active {
      color: #ffffff !important;
      text-decoration: none !important;
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${theme.canvasBg};background-image:${theme.canvasGradient};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  ${preheaderHtml}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.canvasBg}" style="background-color:${theme.canvasBg};background-image:${theme.canvasGradient};margin:0;padding:0;width:100%;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <!--[if mso]>
        <table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td>
        <![endif]-->
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:600px;width:100%;background-color:#ffffff;background-color:rgba(255,255,255,0.92);border:1px solid ${theme.cardBorder};border-radius:16px;overflow:hidden;border-collapse:separate;box-shadow:${theme.cardShadow};backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);">
          <tr>
            <td bgcolor="${theme.topBarBg}" style="background-color:${theme.topBarBg};background-image:${theme.topBarGradient};height:4px;line-height:4px;font-size:4px;">&nbsp;</td>
          </tr>
          <tr>
            <td bgcolor="${theme.headerBg}" style="background-color:${theme.headerBg};background-image:${theme.headerGradient};padding:24px 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="padding-bottom:6px;">
                    <span style="display:inline-block;padding:3px 10px;border-radius:999px;background-color:${theme.pillBg};background-color:rgba(255,255,255,0.12);border:1px solid ${theme.pillBorder};font-size:10px;font-weight:700;letter-spacing:1.3px;text-transform:uppercase;color:${theme.pillColor};line-height:1.4;">${escapeHtml(theme.orgName)}</span>
                  </td>
                </tr>
                <tr>
                  <td style="font-size:22px;font-weight:700;letter-spacing:-0.3px;color:#ffffff;line-height:1.25;">
                    ${escapeHtml(theme.productName)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 26px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1f2937;">
              ${opts.bodyHtml}
            </td>
          </tr>
          <tr>
            <td bgcolor="${theme.footerBg}" style="background-color:${theme.footerBg};border-top:1px solid ${theme.footerBorder};padding:16px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#64748b;">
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
  brand?: HubBrand;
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
  const theme = getEmailBrandTheme(options.brand);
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
    ? `<tr><td style="padding-top:10px;font-size:13px;line-height:1.45;color:${theme.accentText};font-weight:500;">A calendar invite (meeting.ics) is attached to this email.</td></tr>`
    : "";

  const meetingCardHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.panelBg}" style="width:100%;background-color:${theme.panelBg};background-image:${theme.panelGradient};border:1px solid ${theme.panelBorder};border-radius:12px;border-collapse:separate;box-shadow:${theme.panelShadow};">
      <tr>
        <td width="4" bgcolor="${theme.panelLeftBarBg}" style="width:4px;background-color:${theme.panelLeftBarBg};background-image:${theme.panelLeftBarGradient};border-radius:12px 0 0 12px;font-size:1px;line-height:1px;">&nbsp;</td>
        <td style="padding:18px 20px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${theme.accentText};line-height:1.3;padding-bottom:6px;">Upcoming Meeting</td>
            </tr>
            <tr>
              <td style="font-size:18px;font-weight:700;letter-spacing:-0.2px;color:#0f172a;line-height:1.3;padding-bottom:4px;">${safeCircleName}</td>
            </tr>
            <tr>
              <td style="font-size:14px;color:#334155;line-height:1.45;">${safeFormattedDate}${durationSuffix}</td>
            </tr>
            ${calendarNoteHtml}
          </table>
        </td>
      </tr>
    </table>`;

  const goalsSectionHtml = openGoals.length > 0
    ? `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font-size:14px;font-weight:700;letter-spacing:-0.1px;color:#0f172a;padding-bottom:4px;">Your open goals</td>
        </tr>
        <tr>
          <td style="font-size:13px;color:#64748b;padding-bottom:12px;line-height:1.5;">Here are your current open goals to review ahead of the session:</td>
        </tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="border-collapse:separate;width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;overflow:hidden;box-shadow:inset 0 1px 0 rgba(255,255,255,0.95);">
        <thead>
          <tr bgcolor="${theme.tableHeaderBg}" style="background-color:${theme.tableHeaderBg};">
            <th align="left" style="padding:10px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Timeframe</th>
            <th align="left" style="padding:10px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Status</th>
            <th align="left" style="padding:10px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Comments</th>
          </tr>
        </thead>
        <tbody>
          ${openGoals
            .map((goal, index) => {
              const badge = getGoalStatusBadgeStyle(goal.status);
              const borderBottom = index < openGoals.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : "";
              const commentsHtml = goal.comments?.trim()
                ? escapeHtmlWithBreaks(goal.comments.trim())
                : `<span style="color:#94a3b8;">&mdash;</span>`;
              return `<tr>
                <td valign="top" style="padding:11px 14px;${borderBottom}font-size:14px;font-weight:600;color:#0f172a;white-space:nowrap;">${escapeHtml(goal.timeframe)}</td>
                <td valign="top" style="padding:11px 14px;${borderBottom}white-space:nowrap;">
                  <span style="display:inline-block;padding:2px 10px;font-size:12px;font-weight:600;line-height:1.4;border-radius:999px;background-color:${badge.bg};color:${badge.color};border:1px solid ${badge.border};">${escapeHtml(goal.status)}</span>
                </td>
                <td valign="top" style="padding:11px 14px;${borderBottom}font-size:14px;color:#334155;line-height:1.5;">${commentsHtml}</td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>`
    : `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font-size:14px;font-weight:700;letter-spacing:-0.1px;color:#0f172a;padding-bottom:10px;">Your open goals</td>
        </tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;border-collapse:separate;box-shadow:inset 0 1px 0 rgba(255,255,255,0.9);">
        <tr>
          <td style="padding:16px 18px;font-size:14px;line-height:1.6;color:#475569;">
            You don&rsquo;t have any open goals recorded right now. Before we meet, take a moment to think about what you&rsquo;d like to focus on next &mdash; you can add or update goals anytime in the Hubs app.
          </td>
        </tr>
      </table>`;

  const agendaSectionHtml = agenda.length > 0
    ? `
      ${renderEmailSpacer(22)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font-size:14px;font-weight:700;letter-spacing:-0.1px;color:#0f172a;padding-bottom:10px;">Agenda preview</td>
        </tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="border-collapse:separate;width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;overflow:hidden;box-shadow:inset 0 1px 0 rgba(255,255,255,0.95);">
        <tbody>
          ${agenda
            .map((item, index) => {
              const borderBottom = index < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : "";
              const metaParts: string[] = [];
              if (item.durationMinutes) metaParts.push(`${item.durationMinutes} min`);
              if (item.presenter?.trim()) metaParts.push(escapeHtml(item.presenter.trim()));
              const metaHtml = metaParts.length > 0
                ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">${metaParts.join(" &middot; ")}</div>`
                : "";
              const descriptionHtml = item.description?.trim()
                ? `<div style="font-size:13px;color:#475569;margin-top:4px;line-height:1.45;">${escapeHtmlWithBreaks(item.description.trim())}</div>`
                : "";
              return `<tr>
                <td valign="top" width="30" style="padding:11px 8px 11px 14px;${borderBottom}font-size:13px;font-weight:700;color:${theme.accentText};">${item.position}.</td>
                <td valign="top" style="padding:11px 14px 11px 4px;${borderBottom}">
                  <div style="font-size:14px;font-weight:600;color:#0f172a;line-height:1.4;">${escapeHtml(item.title)}</div>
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
    ? `${renderEmailSpacer(24)}${renderEmailCtaButton(safeAppUrl, "Open Innovation Hubs", theme, 220)}`
    : "";

  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${safeAttendeeName},</td>
      </tr>
      <tr>
        <td style="font-size:15px;line-height:1.6;color:#334155;">This is a reminder for your upcoming <strong style="color:#0f172a;">${safeCircleName}</strong> session.</td>
      </tr>
    </table>
    ${renderEmailSpacer(20)}
    ${meetingCardHtml}
    ${renderEmailSpacer(22)}
    ${goalsSectionHtml}
    ${agendaSectionHtml}
    ${ctaSectionHtml}
    ${renderEmailSpacer(22)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="font-size:15px;line-height:1.6;color:#334155;">See you there!</td>
      </tr>
    </table>`;

  return renderKineticsEmailLayout({
    title: `Upcoming ${circleName} Meeting Reminder`,
    preheader: `${circleName} meeting on ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this reminder as a member of ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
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
  brand?: HubBrand,
): string {
  const theme = getEmailBrandTheme(brand);
  const formattedDate = formatMeetingDateNz(meetingDate);
  const agendaRows = agenda
    .map(
      (a, idx) => `<tr>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;font-weight:700;color:${theme.accentText};">${a.position}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:14px;color:#0f172a;">${escapeHtml(a.title)}${a.description ? `<br/><span style="color:#64748b;font-size:12px">${escapeHtml(a.description)}</span>` : ""}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;color:#475569;white-space:nowrap;">${a.durationMinutes ? `${a.durationMinutes} min` : ""}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;color:#475569;">${escapeHtml(a.presenter ?? "")}</td>
    </tr>`,
    )
    .join("");

  const agendaSection = agenda.length
    ? `${renderEmailSpacer(18)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:14px;font-weight:700;color:#0f172a;padding-bottom:10px;">Here&rsquo;s what we&rsquo;ll cover</td></tr></table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="border-collapse:separate;width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;overflow:hidden;">
      <thead>
        <tr bgcolor="${theme.tableHeaderBg}" style="background-color:${theme.tableHeaderBg};">
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">#</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Topic</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Time</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Presenter</th>
        </tr>
      </thead>
      <tbody>${agendaRows}</tbody>
    </table>`
    : `${renderEmailSpacer(14)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:14px;color:#475569;">The agenda will be shared soon.</td></tr></table>`;

  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(attendeeName)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;padding-bottom:8px;">You&rsquo;re confirmed for the <strong style="color:#0f172a;">${escapeHtml(circleName)}</strong> meeting on <strong style="color:#0f172a;">${escapeHtml(formattedDate)}</strong>.</td></tr>
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;">We&rsquo;ve attached a calendar invite so you can add it to your calendar.</td></tr>
    </table>
    ${agendaSection}
    ${renderEmailSpacer(20)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:15px;color:#334155;">See you there!</td></tr></table>`;

  return renderKineticsEmailLayout({
    title: `Confirmed: ${circleName} meeting`,
    preheader: `You're confirmed for ${circleName} on ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this confirmation for ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
  });
}

export function buildMeetingRescheduledEmail(
  attendeeName: string,
  circleName: string,
  meetingDate: string,
  agenda: AgendaSummaryItem[],
  brand?: HubBrand,
): string {
  const theme = getEmailBrandTheme(brand);
  const formattedDate = formatMeetingDateNz(meetingDate);
  const agendaRows = agenda
    .map(
      (a, idx) => `<tr>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;font-weight:700;color:${theme.accentText};">${a.position}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:14px;color:#0f172a;">${escapeHtml(a.title)}${a.description ? `<br/><span style="color:#64748b;font-size:12px">${escapeHtml(a.description)}</span>` : ""}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;color:#475569;white-space:nowrap;">${a.durationMinutes ? `${a.durationMinutes} min` : ""}</td>
      <td style="padding:10px 12px;${idx < agenda.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:13px;color:#475569;">${escapeHtml(a.presenter ?? "")}</td>
    </tr>`,
    )
    .join("");

  const agendaSection = agenda.length
    ? `${renderEmailSpacer(18)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:14px;font-weight:700;color:#0f172a;padding-bottom:10px;">Here&rsquo;s what we&rsquo;ll cover</td></tr></table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="border-collapse:separate;width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;overflow:hidden;">
      <thead>
        <tr bgcolor="${theme.tableHeaderBg}" style="background-color:${theme.tableHeaderBg};">
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">#</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Topic</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Time</th>
          <th align="left" style="padding:10px 12px;font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;border-bottom:1px solid ${theme.subtleCardBorder};">Presenter</th>
        </tr>
      </thead>
      <tbody>${agendaRows}</tbody>
    </table>`
    : `${renderEmailSpacer(14)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:14px;color:#475569;">The agenda will be shared soon.</td></tr></table>`;

  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(attendeeName)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;padding-bottom:8px;">The <strong style="color:#0f172a;">${escapeHtml(circleName)}</strong> meeting has been <strong style="color:#0f172a;">rescheduled</strong>. It will now take place on <strong style="color:#0f172a;">${escapeHtml(formattedDate)}</strong>.</td></tr>
      <tr><td style="font-size:14px;line-height:1.6;color:#475569;">We&rsquo;ve attached an updated calendar invite &mdash; your existing calendar entry will be updated automatically.</td></tr>
    </table>
    ${agendaSection}
    ${renderEmailSpacer(20)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font-size:15px;color:#334155;">See you there!</td></tr></table>`;

  return renderKineticsEmailLayout({
    title: `Rescheduled: ${circleName} meeting`,
    preheader: `${circleName} rescheduled to ${formattedDate}`,
    bodyHtml,
    footerNote: `You are receiving this update for ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
  });
}

export function buildSurveyEmail(
  attendeeName: string,
  circleName: string,
  surveyLink: string,
  questions: string[],
  brand?: HubBrand,
): string {
  const theme = getEmailBrandTheme(brand);
  const qList = questions
    .map(
      (q, i) => `<tr><td style="padding:8px 14px;${i < questions.length - 1 ? `border-bottom:1px solid ${theme.tableDivider};` : ""}font-size:14px;color:#334155;line-height:1.5;"><strong style="color:${theme.accentText};">${i + 1}.</strong> ${escapeHtml(q)}</td></tr>`,
    )
    .join("");
  const bodyHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="font-size:15px;line-height:1.6;color:#0f172a;padding-bottom:8px;">Hi ${escapeHtml(attendeeName)},</td></tr>
      <tr><td style="font-size:15px;line-height:1.6;color:#334155;">Thank you for attending the <strong style="color:#0f172a;">${escapeHtml(circleName)}</strong> meeting. Please take a moment to share your feedback.</td></tr>
    </table>
    ${questions.length > 0 ? `${renderEmailSpacer(18)}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.subtleCardBg}" style="border-collapse:separate;width:100%;background-color:${theme.subtleCardBg};border:1px solid ${theme.subtleCardBorder};border-radius:12px;overflow:hidden;"><tbody>${qList}</tbody></table>` : ""}
    ${renderEmailSpacer(22)}
    ${renderEmailCtaButton(surveyLink, "Complete Survey", theme, 190)}`;

  return renderKineticsEmailLayout({
    title: `${circleName} — Post-Meeting Feedback`,
    preheader: `Share your feedback from ${circleName}`,
    bodyHtml,
    footerNote: `You are receiving this survey as a member of ${circleName} on ${theme.fullName}.`,
    brand: theme.brand,
  });
}
