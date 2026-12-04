// Templates rendered locally for providers without server-side templating (Brevo) — Mailgun uses its own dashboard templates instead.
import { MailVariables } from './mail-provider.interface';

const BRAND_GREEN = '#1FA855';
const LOGO_URL = 'https://i-one-sports.com/favicon.png';
const FONT_STACK = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const TEXT_PRIMARY = '#16181A';
const TEXT_SECONDARY = '#6B7280';
const BORDER = '#EAECEB';
const SURFACE = '#F6F7F6';
const PAGE_BG = '#F1F3F2';

export interface RenderedTemplate {
  subject: string;
  html: string;
  text: string;
}

// Shared header/footer chrome; uses tables since that's the only layout Outlook renders reliably.
function renderLayout(bodyHtml: string): string {
  return `
<!DOCTYPE html>
<html>
  <body style="margin:0; padding:0; background-color:${PAGE_BG}; font-family:${FONT_STACK};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${PAGE_BG}; padding:40px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px; width:100%; background-color:#ffffff; border:1px solid ${BORDER}; border-radius:16px; overflow:hidden;">
            <tr>
              <td style="height:4px; line-height:4px; font-size:0; background-color:${BRAND_GREEN};">&nbsp;</td>
            </tr>
            <tr>
              <td align="center" style="padding:32px 24px 8px;">
                <img
                  src="${LOGO_URL}"
                  alt="I-One"
                  width="44"
                  height="44"
                  style="display:block; width:44px; height:44px; border-radius:11px;"
                />
              </td>
            </tr>
            <tr>
              <td style="padding:28px 32px 36px; color:${TEXT_PRIMARY}; font-size:15px; line-height:1.65;">
                ${bodyHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px; border-top:1px solid ${BORDER}; color:${TEXT_SECONDARY}; font-size:12px; text-align:center;">
                &copy; ${new Date().getFullYear()} I-One Sports &middot; This is an automated message, please don't reply.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();
}

// Shared by every OTP-style template (verification, password reset) so the code box only exists once.
function otpBody(headline: string, description: string, otp: string, expiresInMinutes: string): string {
  return `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">${headline}</h1>
    <p style="margin:0 0 28px; color:${TEXT_SECONDARY}; text-align:center;">${description}</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 28px;">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" style="background-color:${SURFACE}; border:1px solid ${BORDER}; border-radius:10px;">
            <tr>
              <td style="padding:16px 36px; font-size:30px; font-weight:700; letter-spacing:10px; color:${BRAND_GREEN}; text-align:center;">
                ${otp}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">Expires in ${expiresInMinutes} minutes. Didn't request this? You can safely ignore this email.</p>
  `;
}

function emailVerificationTemplate(vars: MailVariables): RenderedTemplate {
  const otp = String(vars.otp ?? vars.code ?? '');
  const expiresInMinutes = String(vars.expiresInMinutes ?? 10);

  return {
    subject: 'Verify your email',
    html: renderLayout(otpBody('Verify your email', "Enter this code to confirm it's really you.", otp, expiresInMinutes)),
    text: `Your verification code is ${otp}. It expires in ${expiresInMinutes} minutes.`,
  };
}

function passwordResetTemplate(vars: MailVariables): RenderedTemplate {
  const otp = String(vars.otp ?? vars.code ?? '');
  const expiresInMinutes = String(vars.expiresInMinutes ?? 15);

  return {
    subject: 'Reset your password',
    html: renderLayout(otpBody('Reset your password', 'Enter this code to reset your password.', otp, expiresInMinutes)),
    text: `Your password reset code is ${otp}. It expires in ${expiresInMinutes} minutes.`,
  };
}

function welcomeTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = vars.firstName || 'there';

  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Welcome to I-One, ${firstName}!</h1>
    <p style="margin:0; color:${TEXT_SECONDARY}; text-align:center;">We're excited to have you on board. Find a pitch nearby, join a session, and get playing.</p>
  `;

  return {
    subject: 'Welcome to I-One!',
    html: renderLayout(body),
    text: `Hello ${firstName},\n\nWelcome to I-One! We're excited to have you on board.\n\nBest regards,\nThe I-One Team`,
  };
}

function verificationSubmittedTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = vars.firstName || 'there';

  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Documents received</h1>
    <p style="margin:0 0 16px; color:${TEXT_SECONDARY}; text-align:center;">Hi ${firstName}, we've received your verification documents and they're now under review.</p>
    <p style="margin:0; color:${TEXT_SECONDARY}; text-align:center;">We'll email you again as soon as a decision is made — this usually takes 1-2 business days.</p>
  `;

  return {
    subject: "We've received your verification documents",
    html: renderLayout(body),
    text: `Hi ${firstName},\n\nWe've received your verification documents and they're now under review. We'll email you again once a decision is made — usually within 1-2 business days.`,
  };
}

function verificationApprovedTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = vars.firstName || 'there';

  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Verification approved</h1>
    <p style="margin:0 0 16px; color:${TEXT_SECONDARY}; text-align:center;">Hi ${firstName}, great news — your verification has been approved.</p>
    <p style="margin:0; color:${TEXT_SECONDARY}; text-align:center;">Your owner wallet is ready and your pitch listings are now live.</p>
  `;

  return {
    subject: 'Your verification has been approved',
    html: renderLayout(body),
    text: `Hi ${firstName},\n\nGreat news — your verification has been approved. Your owner wallet is ready and your pitch listings are now live.`,
  };
}

function verificationRejectedTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = vars.firstName || 'there';
  const reason = String(vars.rejectionReason ?? 'No reason was provided.');

  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Verification not approved</h1>
    <p style="margin:0 0 20px; color:${TEXT_SECONDARY}; text-align:center;">Hi ${firstName}, your recent verification submission wasn't approved.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
      <tr>
        <td style="padding:14px 18px; background-color:${SURFACE}; border:1px solid ${BORDER}; border-radius:10px; color:${TEXT_PRIMARY}; font-size:14px;">
          ${reason}
        </td>
      </tr>
    </table>
    <p style="margin:0; color:${TEXT_SECONDARY}; text-align:center;">Please review the reason above, update your documents, and resubmit whenever you're ready.</p>
  `;

  return {
    subject: 'Your verification needs attention',
    html: renderLayout(body),
    text: `Hi ${firstName},\n\nYour recent verification submission wasn't approved.\n\nReason: ${reason}\n\nPlease review, update your documents, and resubmit whenever you're ready.`,
  };
}

// Label/value rows in a soft box; rows with no value are left out.
function detailsTable(rows: Array<[string, string]>): string {
  const visible = rows.filter(([, value]) => value);
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px; background-color:${SURFACE}; border:1px solid ${BORDER}; border-radius:10px;">
      ${visible
        .map(
          ([label, value], i) => `
      <tr>
        <td style="padding:10px 16px; ${i ? `border-top:1px solid ${BORDER};` : ''} color:${TEXT_SECONDARY}; font-size:13px; white-space:nowrap; vertical-align:top;">${label}</td>
        <td style="padding:10px 16px; ${i ? `border-top:1px solid ${BORDER};` : ''} color:${TEXT_PRIMARY}; font-size:14px; font-weight:600; text-align:right;">${value}</td>
      </tr>`,
        )
        .join('')}
    </table>`;
}

export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// The session's details as label/value rows, empty ones left out. Shared by
// the booked and rescheduled emails so both show the same facts.
function sessionRows(vars: MailVariables, extra: Array<[string, string]> = []): Array<[string, string]> {
  return (
    [
      ['Pitch', String(vars.locationName || 'your pitch')],
      ...extra,
      ['Date', String(vars.date ?? '')],
      ['Time', String(vars.time ?? '')],
      ['Duration', String(vars.duration ?? '')],
      ['Format', String(vars.format ?? '')],
      ['Rules', String(vars.rules ?? '')],
      ['Captain', String(vars.captainName ?? '')],
      ['Payment', String(vars.payment ?? '')],
    ] as Array<[string, string]>
  ).filter(([, value]) => value);
}

const textRows = (rows: Array<[string, string]>): string => rows.map(([label, value]) => `${label}: ${value}`).join('\n');

function sessionEmailBody(headline: string, intro: string, rows: Array<[string, string]>): string {
  return `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">${headline}</h1>
    <p style="margin:0 0 24px; color:${TEXT_SECONDARY}; text-align:center;">${escapeHtml(intro)}</p>
    ${detailsTable(rows.map(([label, value]) => [label, escapeHtml(value)]))}
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">You can see it, and who has joined and paid, in the i-One app.</p>
  `;
}

function sessionCreatedTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = String(vars.firstName || 'there');
  const locationName = String(vars.locationName || 'your pitch');
  const date = String(vars.date ?? '');
  const intro = `Hi ${firstName}, a session has been booked at ${locationName}${date ? ` on ${date}` : ''}.`;
  const rows = sessionRows(vars);

  return {
    subject: date ? `New session at ${locationName}: ${date}, ${vars.time ?? ''}` : `New session booked at ${locationName}`,
    html: renderLayout(sessionEmailBody('New session booked', intro, rows)),
    text: `${intro}\n\n${textRows(rows)}`,
  };
}

function sessionRescheduledTemplate(vars: MailVariables): RenderedTemplate {
  const firstName = String(vars.firstName || 'there');
  const locationName = String(vars.locationName || 'your pitch');
  const date = String(vars.date ?? '');
  const by = vars.rescheduledBy ? ` by ${vars.rescheduledBy}` : '';
  const intro = `Hi ${firstName}, a session at ${locationName} has been moved${by}${date ? ` to ${date}` : ''}.`;
  const was = [vars.previousDate, vars.previousTime].filter(Boolean).join(', ');
  const rows = sessionRows(vars, was ? [['Was', was]] : []);

  return {
    subject: date ? `Session moved at ${locationName}: now ${date}, ${vars.time ?? ''}` : `Session rescheduled at ${locationName}`,
    html: renderLayout(sessionEmailBody('Session rescheduled', intro, rows)),
    text: `${intro}\n\n${textRows(rows)}`,
  };
}

// ─── Batch-sent templates ──────────────────────────────────────────────────
// Sent to many people in one request (MailProvider.sendBatch), so every value
// is a plain substitution: no fallbacks or branches on vars here — callers
// pass ready-made text (e.g. firstName "there", refundLine).

function sessionAtRiskTemplate(vars: MailVariables): RenderedTemplate {
  const intro = `Hi ${vars.firstName}, your ${vars.startTimeLabel} game at ${vars.pitchName} isn't fully paid, so it will be cancelled in ${vars.minutesLeft} minutes.`;
  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Your game is about to be cancelled</h1>
    <p style="margin:0 0 20px; color:${TEXT_SECONDARY}; text-align:center;">${intro}</p>
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">Open the i-One app and pay your share now to keep it. If it's cancelled, any money already paid is refunded.</p>
  `;
  return {
    subject: `Pay now or your ${vars.startTimeLabel} game at ${vars.pitchName} will be cancelled`,
    html: renderLayout(body),
    text: `${intro}\n\nOpen the i-One app and pay your share now to keep it. If it's cancelled, any money already paid is refunded.`,
  };
}

function sessionAutoCancelledTemplate(vars: MailVariables): RenderedTemplate {
  const intro = `Hi ${vars.firstName}, your ${vars.startTimeLabel} game at ${vars.pitchName} was cancelled because it wasn't fully paid by kick-off.`;
  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Game cancelled</h1>
    <p style="margin:0 0 20px; color:${TEXT_SECONDARY}; text-align:center;">${intro}</p>
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">${vars.refundLine}</p>
  `;
  return {
    subject: `Your ${vars.startTimeLabel} game at ${vars.pitchName} was cancelled`,
    html: renderLayout(body),
    text: `${intro}\n\n${vars.refundLine}`,
  };
}

// Tournament emails share one layout: a headline, a line for the reader, the
// facts, and what to do next. They go out as batches through whichever
// provider MAIL_PROVIDER picks. Some providers render each recipient with
// real values; others render the template once with placeholders and fill
// them in per recipient, taking the field names from the first one. To work
// with any of them a template never branches on a value — wording that
// differs per person (approved/declined) is passed in as variables — and
// every tournament email carries the same fields (TOURNAMENT_EMAIL_FIELDS). Values arrive
// already HTML-escaped for the HTML part, so nothing is escaped again here.
export const TOURNAMENT_EMAIL_FIELDS = [
  'firstName', 'tournamentName', 'when', 'pitchName', 'hire', 'decision', 'reasonLine', 'nextLine',
] as const;

type TournamentRow = 'tournamentName' | 'pitchName' | 'when' | 'hire';
const TOURNAMENT_ROW_LABELS: Record<TournamentRow, string> = {
  tournamentName: 'Tournament',
  pitchName: 'Pitch',
  when: 'When',
  hire: 'Pitch hire',
};

function tournamentEmail(
  vars: MailVariables,
  parts: { subject: string; headline: string; intro: string; next: string; rows: TournamentRow[] },
): RenderedTemplate {
  const rows = parts.rows.map((key) => [TOURNAMENT_ROW_LABELS[key], String(vars[key] ?? '')] as [string, string]);
  const greeting = `Hi ${vars.firstName}, ${parts.intro}`;
  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">${parts.headline}</h1>
    <p style="margin:0 0 24px; color:${TEXT_SECONDARY}; text-align:center;">${greeting}</p>
    ${detailsTable(rows)}
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">${parts.next}</p>
  `;
  return { subject: parts.subject, html: renderLayout(body), text: `${greeting}\n\n${textRows(rows)}\n\n${parts.next}` };
}

// To a pitch owner: an organiser asked to use their pitch.
function tournamentBookingRequestTemplate(vars: MailVariables): RenderedTemplate {
  return tournamentEmail(vars, {
    subject: `Tournament booking request: ${vars.pitchName}`,
    headline: 'Tournament booking request',
    intro: `${vars.tournamentName} wants to use ${vars.pitchName}.`,
    next: 'Open the i-One app to approve or decline. The organiser pays the pitch hire to you directly; the slot stays held until you decide.',
    rows: ['tournamentName', 'pitchName', 'when', 'hire'],
  });
}

// To the organiser: an owner approved or declined (decision, reasonLine and
// nextLine are filled in by the sender).
function tournamentBookingDecidedTemplate(vars: MailVariables): RenderedTemplate {
  return tournamentEmail(vars, {
    subject: `${vars.pitchName} ${vars.decision} for ${vars.tournamentName}`,
    headline: `Pitch ${vars.decision}`,
    intro: `the owner of ${vars.pitchName} ${vars.decision} your booking.${vars.reasonLine}`,
    next: String(vars.nextLine),
    rows: ['tournamentName', 'pitchName', 'when'],
  });
}

// To the organiser: every pitch approved, entries are open.
function tournamentOpenTemplate(vars: MailVariables): RenderedTemplate {
  return tournamentEmail(vars, {
    subject: `${vars.tournamentName} is open for entries`,
    headline: 'Entries are open',
    intro: `every pitch owner approved ${vars.tournamentName}. Teams can now register.`,
    next: 'Share the tournament from the i-One app to fill your spots.',
    rows: ['tournamentName', 'when'],
  });
}

// To a pitch owner: the organiser cancelled, the slot is free again.
function tournamentCancelledTemplate(vars: MailVariables): RenderedTemplate {
  return tournamentEmail(vars, {
    subject: `${vars.tournamentName} was cancelled`,
    headline: 'Tournament cancelled',
    intro: `${vars.tournamentName} was cancelled by the organiser.`,
    next: `${vars.pitchName} is free again for those dates.`,
    rows: ['tournamentName', 'pitchName', 'when'],
  });
}

// Team entries and money (TOURNAMENT_ENTRY_UPDATE). The sender fills
// decision (the headline, e.g. "Your team is ready"), reasonLine (what
// happened) and nextLine (what to do next).
function tournamentUpdateTemplate(vars: MailVariables): RenderedTemplate {
  return tournamentEmail(vars, {
    subject: `${vars.tournamentName}: ${vars.decision}`,
    headline: String(vars.decision),
    intro: String(vars.reasonLine),
    next: String(vars.nextLine),
    rows: ['tournamentName', 'when'],
  });
}

function accountDeletedTemplate(vars: MailVariables): RenderedTemplate {
  const body = `
    <h1 style="margin:0 0 12px; font-size:20px; line-height:1.3; font-weight:700; color:${TEXT_PRIMARY}; text-align:center;">Your i-One account has been deleted</h1>
    <p style="margin:0 0 20px; color:${TEXT_SECONDARY}; text-align:center;">Hi ${vars.firstName}, as you asked, your account and personal details have been deleted.</p>
    <p style="margin:0; color:${TEXT_SECONDARY}; font-size:13px; text-align:center;">Records of payments and games you played are kept without your name. You're welcome to sign up again with this email at any time.</p>
  `;
  return {
    subject: 'Your i-One account has been deleted',
    html: renderLayout(body),
    text: `Hi ${vars.firstName}, as you asked, your i-One account and personal details have been deleted.\n\nRecords of payments and games you played are kept without your name. You're welcome to sign up again with this email at any time.`,
  };
}

export const LOCAL_TEMPLATES: Record<string, (vars: MailVariables) => RenderedTemplate> = {
  'session-at-risk': sessionAtRiskTemplate,
  'session-auto-cancelled': sessionAutoCancelledTemplate,
  'account-deleted': accountDeletedTemplate,
  'email-verification': emailVerificationTemplate,
  'password-reset': passwordResetTemplate,
  welcome: welcomeTemplate,
  'verification-submitted': verificationSubmittedTemplate,
  'verification-approved': verificationApprovedTemplate,
  'verification-rejected': verificationRejectedTemplate,
  'session-created': sessionCreatedTemplate,
  'session-rescheduled': sessionRescheduledTemplate,
  'tournament-booking-request': tournamentBookingRequestTemplate,
  'tournament-booking-decided': tournamentBookingDecidedTemplate,
  'tournament-open': tournamentOpenTemplate,
  'tournament-cancelled': tournamentCancelledTemplate,
  'tournament-update': tournamentUpdateTemplate,
};

// Renders a template with the subject and text from plain values and the HTML
// from HTML-escaped values, so user-typed text (a name, a pitch name) can never
// inject markup. Batch providers pass either real values or placeholders.
export function renderTemplate(
  name: string,
  textVars: MailVariables,
  htmlVars: MailVariables,
): RenderedTemplate | null {
  const render = LOCAL_TEMPLATES[name];
  if (!render) return null;
  const plain = render(textVars);
  return { subject: plain.subject, text: plain.text, html: render(htmlVars).html };
}

export const escapeVariables = (vars: MailVariables): MailVariables =>
  Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, escapeHtml(value)]));

