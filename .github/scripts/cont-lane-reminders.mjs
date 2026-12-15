// Weekly "check for new invoices" email for continuous lanes.
// Runs from GitHub Actions (see .github/workflows/cont-lane-reminders.yml).
// Each lane marked "Continuous lane" in the TMS emails its owner once every 7 days.
// Needs repo secrets SUPABASE_KEY (the same key the TMS uses) and RESEND_API_KEY.
// TEST_TO: send one test email to that address only, for every continuous lane, and change nothing.

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;
const RESEND = process.env.RESEND_API_KEY;
const TEST_TO = (process.env.TEST_TO || '').trim();
const APP_URL = process.env.APP_URL || 'https://mkshifl.github.io/shifl-quoting/';
const FROM = 'Shifl Logistics <onboarding@resend.dev>';
const WEEK = 7 * 864e5;

if (!SB_URL || !SB_KEY || !RESEND) {
  console.log('Missing secret(s): ' + [!SB_KEY && 'SUPABASE_KEY', !RESEND && 'RESEND_API_KEY', !SB_URL && 'SUPABASE_URL'].filter(Boolean).join(', ') + '. Nothing sent.');
  process.exit(0);
}

const H = { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' };
async function sb(path, opt = {}) {
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  if (!r.ok) throw new Error('Supabase ' + r.status + ': ' + (await r.text()));
  return r.status === 204 ? null : r.json();
}
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const key = q => [q.customer, q.port, q.zip].map(x => String(x || '').trim().toLowerCase()).join('|');

const lanes = await sb('quotes?select=id,quote_num,customer,port,zip,destination,flat_rates&flat_rates->_contLane->>on=eq.true');
const now = Date.now();
const due = TEST_TO ? lanes : lanes.filter(q => {
  const c = q.flat_rates._contLane || {};
  if (!c.email) return false;
  const last = Date.parse(c.lastReminder || c.since || 0) || 0;
  return now - last >= WEEK;
});
console.log(`${lanes.length} continuous lane(s), ${due.length} due.`);
if (!due.length) process.exit(0);

// Delivered loads on the same customer + lane that aren't invoiced yet
const delivered = await sb('quotes?select=customer,port,zip,status&status=eq.Delivered');
const openCount = {};
delivered.forEach(q => { openCount[key(q)] = (openCount[key(q)] || 0) + 1; });

const byEmail = {};
due.forEach(q => {
  const em = TEST_TO || q.flat_rates._contLane.email.toLowerCase();
  (byEmail[em] = byEmail[em] || []).push(q);
});

let sent = 0, failed = 0;
for (const [em, list] of Object.entries(byEmail)) {
  const stamp = new Date().toISOString();
  const prev = [];
  if (!TEST_TO) {
    for (const q of list) {
      // Re-read and mark first, so a second run can't send twice
      const [row] = await sb(`quotes?select=flat_rates&id=eq.${encodeURIComponent(q.id)}`);
      const fr = row.flat_rates || {};
      prev.push(fr._contLane.lastReminder || null);
      fr._contLane = { ...fr._contLane, lastReminder: stamp };
      await sb(`quotes?id=eq.${encodeURIComponent(q.id)}`, { method: 'PATCH', body: JSON.stringify({ flat_rates: fr }), headers: { Prefer: 'return=minimal' } });
      q.flat_rates = fr;
    }
  }
  const total = list.reduce((s, q) => s + (openCount[key(q)] || 0), 0);
  const rows = list.map(q => {
    const n = openCount[key(q)] || 0;
    return `<tr><td style="padding:8px 10px;border-bottom:1px solid #e5e7eb"><b>${esc(q.customer || '—')}</b><br><span style="color:#6b7280;font-size:12px">${esc(q.port || '—')} → ${esc(q.zip || '—')}${q.destination ? ' · ' + esc(q.destination) : ''} · Quote #${esc(q.quote_num)}</span></td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:13px;color:${n ? '#b45309' : '#374151'};font-weight:${n ? 700 : 400}">${n ? n + ' delivered, not invoiced' : 'Nothing waiting'}</td></tr>`;
  }).join('');
  const name = (list[0].flat_rates._contLane.name || '').split(' ')[0];
  const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1a2e4a">
    <div style="background:#1a2e4a;border-radius:10px;padding:16px 22px;margin-bottom:20px;color:#fff;font-size:20px;font-weight:900">SHIFL</div>
    ${TEST_TO ? '<p style="background:#fef3c7;padding:8px 12px;border-radius:6px;font-size:13px">Test email. In real runs each person gets only their own lanes.</p>' : ''}
    <p style="font-size:15px">${name && !TEST_TO ? 'Hi ' + esc(name) + ',' : 'Hi,'}</p>
    <p style="font-size:15px">Weekly check: do you have new invoices to make on your continuous lane${list.length > 1 ? 's' : ''}?${total ? ` There ${total > 1 ? 'are' : 'is'} <b>${total}</b> delivered load${total > 1 ? 's' : ''} not invoiced yet.` : ''}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">${rows}</table>
    <p><a href="${APP_URL}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Open the TMS</a></p>
    <p style="color:#9ca3af;font-size:11px;margin-top:24px">You get this because the lane is marked as a continuous lane. Uncheck "Continuous lane" on the load to stop it.</p>
  </body></html>`;
  const subject = (TEST_TO ? '[TEST] ' : '') + `Weekly check: new invoices on your continuous lane${list.length > 1 ? 's' : ''}` + (total ? ` (${total} waiting)` : '');
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + RESEND, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [em], subject, html }),
    });
    if (!r.ok) throw new Error('Resend ' + r.status + ': ' + (await r.text()));
    sent++; console.log(`Sent to ${em}: ${list.length} lane(s).`);
  } catch (e) {
    failed++; console.error(`Failed for ${em}: ${e.message}`);
    if (!TEST_TO) {
      for (let i = 0; i < list.length; i++) {
        const fr = { ...list[i].flat_rates, _contLane: { ...list[i].flat_rates._contLane, lastReminder: prev[i] } };
        try { await sb(`quotes?id=eq.${encodeURIComponent(list[i].id)}`, { method: 'PATCH', body: JSON.stringify({ flat_rates: fr }), headers: { Prefer: 'return=minimal' } }); } catch (_) {}
      }
    }
  }
}
console.log(`Done: ${sent} sent, ${failed} failed.`);
if (failed) process.exit(1);
