// Master Logs dashboard (vanilla JS, no build step).
// All timestamps arrive in UTC and are displayed in Asia/Kolkata (IST).

const $ = (sel) => document.querySelector(sel);
const state = { key: sessionStorage.getItem('mlKey') || '', page: 1, filters: {}, stream: null };

const CATEGORY = { products: 'Products', collections: 'Collections', discounts: 'Discounts', themes_code: 'Themes & code' };
const ACTOR_LABEL = { staff: 'Staff', app: 'App / API', deployment: 'Deployment', unknown: 'Unknown' };
const FLAG = {
  unknown_actor: ['Incomplete attribution', 'flag-warn'],
  outside_deploy_window: ['Outside deploy window', 'flag-bad'],
  out_of_order: ['Arrived out of order', 'flag-warn'],
};
const DIFF_NOTE = {
  full: 'Before values come from the last stored snapshot of this resource; after values come from the webhook payload.',
  created: 'Resource created: all tracked fields are new.',
  deleted: 'Delete webhooks contain only the ID; the "before" values come from the last stored snapshot.',
  no_prior_snapshot:
    'Previous values unavailable: this is the first event seen for this resource, and Shopify update webhooks contain only the new state. Later changes will show a full diff. (Supplement: baseline snapshot sync at connect time.)',
  no_field_changes:
    'The webhook fired but none of the tracked fields changed (e.g. a metafield, image or inventory-level change not included in the payload).',
  out_of_order: 'This event is older than the state already recorded, so it was logged without overwriting newer data.',
  not_supplied: 'The event source does not supply before/after values for this activity.',
};

const IST = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const ist = (iso) => (iso ? `${IST.format(new Date(iso))} IST` : '—');

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${state.key}` } });
  if (res.status === 401) {
    signOut('Your key was rejected.');
    throw new Error('unauthorized');
  }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || res.statusText);
  return body;
}

// ---- Filters ---------------------------------------------------------------------
function readFilters() {
  const data = Object.fromEntries(new FormData($('#filters')).entries());
  const f = {};
  for (const [k, v] of Object.entries(data)) {
    if (!v) continue;
    // datetime-local has no zone: the user enters IST, so append +05:30.
    f[k] = k === 'from' || k === 'to' ? new Date(`${v}:00+05:30`).toISOString() : v;
  }
  return f;
}
const qs = (extra = {}) => new URLSearchParams({ ...state.filters, ...extra }).toString();

// ---- Rendering -------------------------------------------------------------------
function actorCell(a) {
  const name = a.actor_name ? esc(a.actor_name) : '<span class="muted">Unknown / not supplied by event source</span>';
  return `<span class="chip ${esc(a.actor_type)}">${ACTOR_LABEL[a.actor_type]}</span><span class="actor-name">${name}</span>`;
}
const flagChips = (flags) =>
  flags.length ? `<div class="flags">${flags.map((f) => `<span class="chip ${FLAG[f]?.[1] ?? ''}">${esc(FLAG[f]?.[0] ?? f)}</span>`).join('')}</div>` : '';

async function loadSummary() {
  const { data: s } = await api(`/api/activities/summary?${qs()}`);
  const pct = s.total ? Math.round((s.unknownActor / s.total) * 100) : 0;
  $('#stats').innerHTML = [
    ['Activities', s.total, s.byCategory.map((c) => `${CATEGORY[c.category] ?? c.category}: ${c.n}`).join(' · ') || '—'],
    ['Last 24 hours', s.last24h, s.byStore.map((x) => `${x.store_name}: ${x.n}`).join(' · ') || '—'],
    ['Unknown actor', s.unknownActor, `${pct}% of activities lack attribution`],
    ['Avg. ingestion delay', s.avgDelaySeconds == null ? '—' : `${s.avgDelaySeconds}s`, 'event time → received time'],
    ['Dead-letter deliveries', s.deadDeliveries, s.deadDeliveries ? 'needs attention' : 'none'],
  ]
    .map(([l, v, sub]) => `<div class="stat"><div class="label">${l}</div><div class="value">${esc(v)}</div><div class="sub">${esc(sub)}</div></div>`)
    .join('');
}

async function loadRows(highlightId) {
  const { data, pagination } = await api(`/api/activities?${qs({ page: state.page })}`);
  $('#rows').innerHTML = data
    .map(
      (a) => `<tr tabindex="0" data-id="${a.id}" class="${a.id === highlightId ? 'fresh' : ''}">
        <td class="time">${esc(a.event_time_ist)}</td>
        <td>${esc(a.store_name)}<div class="muted">${esc(a.shop_domain)}</div></td>
        <td><span class="chip">${esc(CATEGORY[a.category] ?? a.category)}</span></td>
        <td>${esc(a.action)}</td>
        <td class="desc">${esc(a.description)}${flagChips(a.flags)}</td>
        <td>${actorCell(a)}</td>
        <td>${esc(a.source_surface)}</td>
      </tr>`
    )
    .join('');
  $('#empty').hidden = data.length > 0;
  $('#page-info').textContent = `Page ${pagination.page} of ${Math.max(pagination.totalPages, 1)} · ${pagination.total} activities`;
  $('#prev').disabled = pagination.page <= 1;
  $('#next').disabled = pagination.page >= pagination.totalPages;
  $('#export').href = `/api/activities/export?${qs({ key: state.key })}`;
}

const refresh = (highlightId) => Promise.all([loadSummary(), loadRows(highlightId)]).catch((e) => console.error(e));

async function showDetail(id) {
  const { data: a } = await api(`/api/activities/${id}`);
  const diffRows = (a.changed_fields ?? Object.keys(a.updated_values ?? {}))
    .map((f) => {
      const before = a.previous_values && f in a.previous_values ? a.previous_values[f] : undefined;
      const after = a.updated_values && f in a.updated_values ? a.updated_values[f] : undefined;
      const show = (v) => (v === undefined ? '<span class="muted">not available</span>' : v === null ? '<span class="muted">(empty)</span>' : esc(v));
      return `<tr><td>${esc(f)}</td><td class="before">${show(before)}</td><td class="after">${show(after)}</td></tr>`;
    })
    .join('');
  $('#detail-title').textContent = a.description;
  $('#detail-body').innerHTML = `
    <dl class="kv">
      <dt>Store</dt><dd>${esc(a.store_name)} (${esc(a.shop_domain)})</dd>
      <dt>Category / action</dt><dd>${esc(CATEGORY[a.category] ?? a.category)} / ${esc(a.action)}</dd>
      <dt>Resource</dt><dd>${esc(a.resource_name ?? '—')}<div class="muted">${esc(a.resource_type)} · ${esc(a.resource_id ?? '—')}</div></dd>
      <dt>Actor</dt><dd>${actorCell(a)}<div class="muted">${esc(a.actor_id ? `ID ${a.actor_id} · ` : '')}${esc(a.actor_source)}</div></dd>
      <dt>Source / surface</dt><dd>${esc(a.source_surface)} · topic <code>${esc(a.topic)}</code></dd>
      <dt>Event time</dt><dd>${esc(a.event_time_ist)}<div class="muted">${esc(a.event_timestamp_utc ?? '')} (UTC)</div></dd>
      <dt>Received</dt><dd>${esc(a.received_time_ist)}<div class="muted">delay ${esc(a.ingestion_delay_seconds ?? '—')}s · duplicate deliveries ignored: ${esc(a.duplicate_count)}</div></dd>
      <dt>Source event ID</dt><dd><code>${esc(a.source_event_id)}</code></dd>
      <dt>Flags</dt><dd>${flagChips(a.flags) || '—'}</dd>
    </dl>
    <h2>Changes</h2>
    <p class="note">${esc(DIFF_NOTE[a.diff_status] ?? a.diff_status)}</p>
    ${diffRows ? `<div class="table-wrap"><table class="diff"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>${diffRows}</tbody></table></div>` : ''}
    <details><summary>Raw event payload</summary><pre>${esc(JSON.stringify(a.raw_payload, null, 2))}</pre></details>`;
  $('#detail').showModal();
}

// ---- Live updates (SSE) ----------------------------------------------------------
function startStream() {
  state.stream?.close();
  state.stream = new EventSource(`/api/activities/stream?key=${encodeURIComponent(state.key)}`);
  state.stream.addEventListener('open', () => ($('#live').hidden = false));
  state.stream.addEventListener('error', () => ($('#live').hidden = true));
  state.stream.addEventListener('activity', (e) => {
    if (state.page === 1) refresh(JSON.parse(e.data).id);
    else loadSummary();
  });
}

// ---- Session ---------------------------------------------------------------------
async function signIn() {
  try {
    const { data: stores } = await api('/api/stores');
    sessionStorage.setItem('mlKey', state.key);
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#logout').hidden = false;
    $('#who').textContent = `${stores.length} store${stores.length === 1 ? '' : 's'} visible`;
    const select = $('select[name="storeId"]');
    select.innerHTML =
      '<option value="">All stores</option>' +
      stores.map((s) => `<option value="${s.id}">${esc(s.storeName)} (${esc(s.installationStatus)})</option>`).join('');
    await refresh();
    startStream();
  } catch (e) {
    if (e.message !== 'unauthorized') {
      $('#login-error').textContent = e.message;
      $('#login-error').hidden = false;
    }
  }
}

function signOut(message) {
  state.stream?.close();
  sessionStorage.removeItem('mlKey');
  state.key = '';
  $('#app').hidden = true;
  $('#logout').hidden = true;
  $('#live').hidden = true;
  $('#who').textContent = '';
  $('#login').hidden = false;
  $('#login-error').textContent = message || '';
  $('#login-error').hidden = !message;
}

// ---- Wiring ------------------------------------------------------------------------
$('#login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  state.key = $('#api-key').value.trim();
  signIn();
});
$('#logout').addEventListener('click', () => signOut());
$('#filters').addEventListener('submit', (e) => {
  e.preventDefault();
  state.filters = readFilters();
  state.page = 1;
  refresh();
});
$('#filters').addEventListener('reset', () => {
  setTimeout(() => {
    state.filters = {};
    state.page = 1;
    refresh();
  });
});
$('#prev').addEventListener('click', () => (state.page--, loadRows()));
$('#next').addEventListener('click', () => (state.page++, loadRows()));
$('#rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) showDetail(tr.dataset.id);
});
$('#rows').addEventListener('keydown', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    showDetail(tr.dataset.id);
  }
});
$('#close-detail').addEventListener('click', () => $('#detail').close());

if (state.key) signIn();
else $('#login').hidden = false;
