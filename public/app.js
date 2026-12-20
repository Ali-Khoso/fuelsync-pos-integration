const API = '/api/v1';
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (c) => '$' + Math.round(c / 100).toLocaleString('en-US');
const num = (n) => Number(n).toLocaleString('en-US');
const chip = (s) => `<span class="chip ${esc(s)}">${esc(s)}</span>`;
const ago = (sec) => (sec == null ? 'never' : sec < 90 ? `${sec}s ago` : sec < 5400 ? `${Math.round(sec / 60)}m ago` : `${Math.round(sec / 3600)}h ago`);

async function get(path) {
  const r = await fetch(API + path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
async function post(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${r.status}`);
  return j;
}
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3600);
}

const state = { items: [], stores: [], tab: 'conflicts' };

function renderKpis(summary, stores, jobs) {
  const sales = summary.daily.reduce((a, d) => a + d.fuel_cents + d.merch_cents, 0);
  const gal = summary.daily.reduce((a, d) => a + d.gallons, 0);
  const txns = summary.daily.reduce((a, d) => a + d.txns, 0);
  const online = stores.filter((s) => s.status !== 'offline').length;
  const missing = stores.reduce((a, s) => a + s.missing, 0);
  $('#kpis').innerHTML = [
    ['7-day sales', money0(sales), ''],
    ['Fuel gallons', num(Math.round(gal)), ''],
    ['Transactions', num(txns), ''],
    ['Stores online', `${online} / ${stores.length}`, online < stores.length ? 'warn' : ''],
    ['Missing transactions', num(missing), missing ? 'warn' : ''],
    ['Jobs retrying / dead', `${jobs.retrying} / ${jobs.dead}`, jobs.dead ? 'warn' : ''],
  ]
    .map(([l, v, c]) => `<div class="kpi ${c}"><b>${v}</b><span>${l}</span></div>`)
    .join('');
  $('#queuePill').textContent = `queue: ${jobs.queued} waiting, ${jobs.done} done`;
}

function renderStores(stores) {
  state.stores = stores;
  const body = $('#storesTable tbody');
  body.innerHTML = stores
    .map((s) => {
      const gaps = s.gaps.length ? s.gaps.map((g) => `#${g.from}-${g.to}`).join(', ') + ` (${s.missing} missing)` : '<span style="color:#94a3b8">none</span>';
      const offline = s.status === 'offline';
      return `<tr data-id="${esc(s.id)}">
        <td><b>${esc(s.id)}</b> <span style="color:#64748b">${esc(s.city)}, ${esc(s.state)}</span></td>
        <td>${s.vendor === 'passport' ? 'Gilbarco Passport' : 'Verifone Commander'}</td>
        <td>${chip(s.status)}</td>
        <td>${ago(s.seen_ago_sec)}</td>
        <td class="r">${num(s.txn_count)}</td>
        <td class="r">${money(s.today_sales_cents)}</td>
        <td>${gaps}</td>
        <td>
          <button class="btn" data-act="batch">Send sales</button>
          <button class="btn" data-act="${offline ? 'online' : 'offline'}">${offline ? 'Back online' : 'Go offline'}</button>
          ${s.missing ? '<button class="btn" data-act="backfill">Backfill gaps</button>' : ''}
          <button class="btn" data-act="resend">Re-send file</button>
        </td></tr>`;
    })
    .join('');
}

function renderChart(summary) {
  const d = summary.daily;
  if (!d.length) return ($('#chart').innerHTML = '<div class="empty">No data yet</div>');
  const W = 620, H = 230, pl = 46, pb = 28, pt = 12;
  const max = Math.max(...d.map((x) => x.fuel_cents + x.merch_cents)) * 1.08 || 1;
  const bw = (W - pl - 10) / d.length;
  const y = (v) => pt + (H - pt - pb) * (1 - v / max);
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Daily sales, fuel and merchandise">`;
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    svg += `<line x1="${pl}" x2="${W - 6}" y1="${y(v)}" y2="${y(v)}" stroke="#e2e8f0"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="#64748b">${money0(v)}</text>`;
  }
  d.forEach((x, i) => {
    const bx = pl + i * bw + bw * 0.16, w = bw * 0.68;
    const yf = y(x.fuel_cents), ym = y(x.fuel_cents + x.merch_cents);
    svg += `<rect x="${bx}" y="${yf}" width="${w}" height="${y(0) - yf}" fill="#f59e0b" rx="2"><title>${x.date} fuel ${money(x.fuel_cents)}</title></rect>`;
    svg += `<rect x="${bx}" y="${ym}" width="${w}" height="${yf - ym}" fill="#0d9488" rx="2"><title>${x.date} merchandise ${money(x.merch_cents)}</title></rect>`;
    svg += `<text x="${bx + w / 2}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#64748b">${x.date.slice(5)}</text>`;
  });
  svg += `<rect x="${pl}" y="0" width="10" height="10" fill="#f59e0b" rx="2"/><text x="${pl + 14}" y="9" font-size="10" fill="#475569">Fuel</text><rect x="${pl + 54}" y="0" width="10" height="10" fill="#0d9488" rx="2"/><text x="${pl + 68}" y="9" font-size="10" fill="#475569">Merchandise</text></svg>`;
  $('#chart').innerHTML = svg;
  $('#grades').innerHTML = summary.byGrade
    .map((g) => `<div class="grade"><b>${num(Math.round(g.gallons))} gal</b><span>${esc(g.grade)} · ${money0(g.cents)}</span></div>`)
    .join('');
}

function renderTanks(tanks) {
  const byStore = {};
  tanks.forEach((t) => (byStore[t.store_id] ??= []).push(t));
  $('#tanks').innerHTML = Object.entries(byStore)
    .map(
      ([id, ts]) =>
        `<div class="tankrow"><b>${esc(id)}</b><div class="bars">${ts
          .map((t) => `<div class="bar ${t.pct < 30 ? 'low' : t.pct < 50 ? 'mid' : ''}" title="${esc(t.grade)}: ${Math.round(t.gallons)} of ${t.capacity} gal"><i style="width:${t.pct}%"></i><span>${esc(t.grade.slice(0, 4))} ${t.pct}%</span></div>`)
          .join('')}</div></div>`,
    )
    .join('');
}

function renderRuns(runs) {
  $('#runsTable tbody').innerHTML = runs
    .slice(0, 14)
    .map(
      (r) => `<tr><td>${esc(r.store_id)}</td><td>${esc(r.kind)}</td><td>${chip(r.status)}</td><td class="r">${r.received}</td><td class="r">${r.inserted}</td><td class="r">${r.duplicates ? `<b>${r.duplicates}</b>` : 0}</td><td class="r">${r.rejected}</td><td class="r">${r.sensitive_dropped || 0}</td></tr>`,
    )
    .join('');
}

function renderPriceChanges(rows) {
  $('#pcTable tbody').innerHTML = rows
    .slice(0, 12)
    .map(
      (r) => `<tr title="${esc(r.error || '')}"><td>${r.id}</td><td>${esc(r.store_id)}</td><td>${esc(r.description || r.upc)}</td><td class="r">${r.old_cents == null ? '-' : money(r.old_cents)}</td><td class="r">${money(r.new_cents)}</td><td>${chip(r.status)}${r.status === 'pending' && r.attempts ? ` <span style="color:#92400e;font-size:11px">retry ${r.attempts}</span>` : ''}</td></tr>`,
    )
    .join('');
}

function renderRec(rows) {
  const sorted = [...rows].sort((a, b) => (a.status === b.status ? 0 : a.status === 'variance' ? -1 : 1)); // problems first
  $('#recTable tbody').innerHTML = sorted
    .slice(0, 16)
    .map(
      (r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.store_id)}</td><td class="r">${money(r.pos_card_cents)}</td><td class="r">${money(r.gross_cents)}</td><td class="r" style="color:${r.variance_cents ? '#b91c1c' : 'inherit'}">${money(r.variance_cents)}</td><td class="r">${money(r.fees_cents)}</td><td class="r">${r.chargebacks_cents ? money(r.chargebacks_cents) : '-'}</td><td class="r">${money(r.expected_deposit_cents)}</td><td>${chip(r.status)}</td></tr>`,
    )
    .join('');
}

async function renderLog() {
  const pane = $('#logPane');
  if (state.tab === 'conflicts') {
    const rows = await get('/conflicts?limit=15');
    pane.innerHTML = rows.length
      ? `<table><thead><tr><th>When</th><th>Store</th><th>Item</th><th class="r">Store had</th><th class="r">Back office applied</th><th>Resolution</th></tr></thead><tbody>${rows
          .map((r) => `<tr><td>${new Date(r.created_at).toLocaleTimeString()}</td><td>${esc(r.store_id)}</td><td>${esc(r.description)}</td><td class="r">${money(r.store_cents)}</td><td class="r">${money(r.backoffice_cents)}</td><td>${esc(r.resolution)}</td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="empty">No conflicts yet. Use "Simulate store-side edit", then push a price to that store.</div>';
  } else if (state.tab === 'audit') {
    const rows = await get('/audit?limit=20');
    pane.innerHTML = `<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Store</th><th>Detail</th></tr></thead><tbody>${rows
      .map((r) => `<tr><td>${new Date(r.at).toLocaleTimeString()}</td><td>${esc(r.actor)}</td><td>${esc(r.action)}</td><td>${esc(r.store_id || '')}</td><td style="color:#64748b">${esc(JSON.stringify(r.detail))}</td></tr>`)
      .join('')}</tbody></table>`;
  } else {
    const rows = await get('/events?limit=20');
    pane.innerHTML = `<table><thead><tr><th>When</th><th>Event</th><th>Payload</th><th>Delivered</th></tr></thead><tbody>${rows
      .map((r) => `<tr><td>${new Date(r.created_at).toLocaleTimeString()}</td><td>${esc(r.event)}</td><td style="color:#64748b">${esc(JSON.stringify(r.payload))}</td><td>${r.delivered ? 'yes' : 'queued'}</td></tr>`)
      .join('')}</tbody></table>`;
  }
}

async function refresh() {
  try {
    const [summary, stores, jobs, tanks, runs, pcs, rec] = await Promise.all([
      get('/sales/summary?days=7'), get('/stores'), get('/jobs/stats'), get('/tanks'), get('/sync-runs?limit=14'), get('/price-changes?limit=12'), get('/reconciliation?days=7'),
    ]);
    renderKpis(summary, stores, jobs);
    renderStores(stores);
    renderChart(summary);
    renderTanks(tanks);
    renderRuns(runs);
    renderPriceChanges(pcs);
    renderRec(rec);
    await renderLog();
    if (!$('#pcStores').children.length) buildPriceForm(stores);
  } catch (e) {
    console.error(e);
  }
}

async function buildPriceForm(stores) {
  state.items = await get('/items');
  $('#pcItem').innerHTML = state.items.map((i) => `<option value="${esc(i.upc)}" data-price="${i.price_cents}">${esc(i.description)} (${esc(i.department)})</option>`).join('');
  $('#pcStores').innerHTML = stores.map((s) => `<label><input type="checkbox" value="${esc(s.id)}" ${s.id === stores[0].id ? 'checked' : ''}/>${esc(s.id)}</label>`).join('');
  const sync = () => {
    const o = $('#pcItem').selectedOptions[0];
    $('#pcPrice').value = ((Number(o.dataset.price) + 10) / 100).toFixed(2);
  };
  $('#pcItem').addEventListener('change', sync);
  sync();
}

const selectedStores = () => [...$('#pcStores').querySelectorAll('input:checked')].map((i) => i.value);

$('#priceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const storeIds = selectedStores();
  if (!storeIds.length) return toast('Pick at least one store');
  try {
    const r = await post('/price-changes', { storeIds, upc: $('#pcItem').value, newPrice: Number($('#pcPrice').value) });
    toast(`Queued ${r.created.length} price change(s). The worker pushes them and retries offline stores.`);
  } catch (err) {
    toast('Rejected: ' + err.message);
  }
  refresh();
});

$('#pcEdit').addEventListener('click', async () => {
  const ids = selectedStores();
  if (!ids.length) return toast('Pick a store');
  const cur = Number($('#pcItem').selectedOptions[0].dataset.price);
  try {
    await post('/sim/local-price-edit', { storeId: ids[0], upc: $('#pcItem').value, newPrice: (cur + 5) / 100 });
    toast(`${ids[0]} manager changed the price at the register. Now push a price to ${ids[0]} to see the conflict handled.`);
  } catch (err) {
    toast(err.message);
  }
});

$('#storesTable').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('tr').dataset.id;
  b.disabled = true;
  try {
    const act = b.dataset.act;
    if (act === 'batch') {
      const r = await post('/sim/batch', { storeId: id });
      toast(r.note ? `${id}: ${r.note}` : `${id} sent ${r.sent} sales`);
    } else if (act === 'offline') {
      await post('/sim/offline', { storeId: id, offline: true });
      toast(`${id} lost its connection. Sales keep recording locally; pushes will retry.`);
    } else if (act === 'online') {
      const r = await post('/sim/offline', { storeId: id, offline: false });
      toast(`${id} is back${r.flushed ? `, synced ${r.flushed} queued sales` : ''}`);
    } else if (act === 'backfill') {
      const r = await post('/sim/backfill', { storeId: id });
      toast(`${id}: re-sent ${r.resent} missing sales, gaps closed`);
    } else if (act === 'resend') {
      await post('/sim/resend', { storeId: id });
      toast(`${id} re-sent its last file: every sale is a duplicate, nothing is double-counted`);
    }
  } catch (err) {
    toast(err.message);
  }
  await refresh();
});

document.querySelectorAll('.tab').forEach((t) =>
  t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.remove('on'));
    t.classList.add('on');
    state.tab = t.dataset.tab;
    renderLog();
  }),
);

get('/health').then((h) => { if (!h.demoMode) $('#demoPill').style.display = 'none'; }).catch(() => {});
refresh();
setInterval(refresh, 4000);
