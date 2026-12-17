// Late clock-in check — run by .github/workflows/main.yml every 15 minutes.
// Reads the real tables (workers, clock_entries) in New York time and emails a worker
// whose shift started 15–30 minutes ago and who has not clocked in.
// Needs GitHub secrets: SUPABASE_URL, SUPABASE_KEY (service role key), RESEND_API_KEY,
// and optionally RESEND_FROM (a sender on a domain verified in Resend).
// If any required secret is missing it does nothing and exits without an error.
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';

const { SUPABASE_URL, SUPABASE_KEY, RESEND_API_KEY } = process.env;
const FROM = process.env.RESEND_FROM || 'onboarding@resend.dev';
const LATE_MIN = 15;     // minutes after scheduled start before a worker counts as late
const WINDOW_MIN = 15;   // matches the 15-minute schedule, so each worker is emailed once
const TZ = 'America/New_York';
const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

function nyNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'long',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, day: parts.weekday, mins: (+parts.hour % 24) * 60 + +parts.minute };
}
const nyDate = ts => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ts));
const fmt = t => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };

async function main() {
  if (!SUPABASE_URL || !SUPABASE_KEY || !RESEND_API_KEY) {
    console.log('Secrets not set (SUPABASE_URL, SUPABASE_KEY, RESEND_API_KEY) — skipping.');
    return;
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  const resend = new Resend(RESEND_API_KEY);
  const now = nyNow();
  if (!DAYS.includes(now.day)) return;

  const { data: workers, error: wErr } = await supabase.from('workers').select('id, name, email, schedule');
  if (wErr) { console.error('Could not read workers:', wErr.message); process.exitCode = 1; return; }

  const since = new Date(Date.now() - 36 * 3600e3).toISOString();
  const { data: entries, error: eErr } = await supabase.from('clock_entries').select('worker_id, clock_in, clock_out').gte('clock_in', since);
  if (eErr) { console.error('Could not read clock entries:', eErr.message); process.exitCode = 1; return; }

  for (const w of workers || []) {
    if (!w.email) continue;
    let sched = w.schedule;
    try { if (typeof sched === 'string') sched = JSON.parse(sched); } catch { continue; }
    const ds = sched?.[now.day];
    if (!ds?.active || !ds.start) continue;
    const [sh, sm] = ds.start.split(':').map(Number);
    const lateAt = sh * 60 + sm + LATE_MIN;
    if (now.mins < lateAt || now.mins >= lateAt + WINDOW_MIN) continue;

    const here = (entries || []).some(e => e.worker_id === w.id &&
      (nyDate(e.clock_in) === now.date || (!e.clock_out && Date.now() - new Date(e.clock_in) < 24 * 3600e3)));
    if (here) continue;

    try {
      await resend.emails.send({
        from: FROM,
        to: w.email,
        subject: 'Clock-in Reminder',
        html: `<p>Hello ${String(w.name).replace(/[<>&]/g, '')},</p><p>Your shift started at <strong>${fmt(ds.start)}</strong> and you haven't clocked in yet. Please clock in as soon as possible.</p>`,
      });
      console.log(`Reminder sent to ${w.name}`);
    } catch (err) {
      console.error(`Failed to email ${w.name}:`, err?.message || err);
    }
  }
}

main();
