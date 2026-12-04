import { escapeVariables, renderTemplate, TOURNAMENT_EMAIL_FIELDS } from './templates';

// The tournament emails must come out right whichever provider MAIL_PROVIDER
// picks: rendered per person with real values, or rendered once with
// placeholders that the provider fills in per person.
const TEMPLATES = ['tournament-booking-request', 'tournament-booking-decided', 'tournament-open', 'tournament-cancelled', 'tournament-update'];

const values = {
  firstName: 'Ada',
  tournamentName: 'Lekki <Super> Cup',
  when: 'Sat 21 Nov, 2:00 PM – 5:00 PM',
  pitchName: 'Lakowe Turf',
  hire: '₦24,000 (paid directly to the owner)',
  decision: 'declined',
  reasonLine: ' Reason: Maintenance',
  nextLine: 'Your tournament is back in draft.',
};

const placeholders = (suffix: string) =>
  Object.fromEntries(TOURNAMENT_EMAIL_FIELDS.map((key) => [key, `{{${key}${suffix}}}`]));

describe('tournament email templates', () => {
  it.each(TEMPLATES)('%s renders with real values, HTML-escaped in the HTML only', (name) => {
    const rendered = renderTemplate(name, values, escapeVariables(values))!;
    expect(rendered.subject).not.toMatch(/undefined|null/);
    expect(rendered.text).toContain('Hi Ada,');
    expect(rendered.text).toContain('Lekki <Super> Cup');
    expect(rendered.html).toContain('Lekki &lt;Super&gt; Cup');
    expect(rendered.html).not.toContain('<Super>');
  });

  it.each(TEMPLATES)('%s renders once with placeholders (no branching on values)', (name) => {
    const rendered = renderTemplate(name, placeholders(''), placeholders('_html'))!;
    expect(rendered.text).toContain('{{firstName}}');
    expect(rendered.html).toContain('{{firstName_html}}');
    expect(`${rendered.subject}${rendered.text}${rendered.html}`).not.toMatch(/undefined|null/);
  });

  it('approved and declined differ only by the values passed in', () => {
    const approved = renderTemplate('tournament-booking-decided', { ...values, decision: 'approved', reasonLine: '', nextLine: 'Entries open soon.' }, {})!;
    const declined = renderTemplate('tournament-booking-decided', values, {})!;
    expect(approved.subject).toBe('Lakowe Turf approved for Lekki <Super> Cup');
    expect(declined.subject).toBe('Lakowe Turf declined for Lekki <Super> Cup');
    expect(declined.text).toContain('declined your booking. Reason: Maintenance');
    expect(approved.text).toContain('Entries open soon.');
  });

  it('the booking request shows the hire; the open email shows no pitch rows', () => {
    expect(renderTemplate('tournament-booking-request', values, values)!.text).toContain('Pitch hire: ₦24,000');
    const open = renderTemplate('tournament-open', values, values)!.text;
    expect(open).not.toContain('Pitch:');
    expect(open).toContain('When: Sat 21 Nov');
  });
});
