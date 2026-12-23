/* ══════════════════════════════════════
   INIT & AUTH
══════════════════════════════════════ */
const API = () => (localStorage.getItem('sda_admin_api') || '').replace(/\/+$/, '');
const TOKEN = () => localStorage.getItem('sda_admin_token') || '';

function logout() {
  localStorage.removeItem('sda_admin_token');
  localStorage.removeItem('sda_admin_user');
  window.location.href = 'login.html';
}

async function apiFetch(path, opts = {}) {
  try {
    const res = await fetch(API() + path, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN() },
      ...opts,
    });
    if (res.status === 401) {
      logout();
      return null;
    }
    if (res.status === 403) {
      const d = await res.json().catch(() => ({}));
      toast(d.error || 'Access denied', 'danger');
      return null;
    }
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error || 'Request failed', 'danger');
      return null;
    }
    return await res.json();
  } catch (e) {
    toast('Network error — check connection', 'danger');
    return null;
  }
}

// Decode JWT payload locally (no network needed)
function decodeToken(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
}

async function init() {
  const token = TOKEN();
  if (!token) {
    window.location.href = 'login.html';
    return;
  }

  // Check expiry locally before hitting the network
  const payload = decodeToken(token);
  if (!payload || Date.now() / 1000 > payload.exp) {
    logout();
    return;
  }

  const me = await apiFetch('/api/auth/me');
  if (!me) {
    toast('Could not verify your session. Reload to try again.', 'danger');
    return;
  }
  if (me.role !== 'superadmin') {
    toast('Super admin access required', 'danger');
    setTimeout(() => (window.location.href = 'admin.html'), 1500);
    return;
  }

  _currentAdminId = me._id || me.id || null;
  startSessionWatcher();

  const initials =
    me.name
      ?.split(' ')
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'S';
  document.getElementById('sidebar-avatar').textContent = initials;
  document.getElementById('sidebar-name').textContent = me.name || 'Super Admin';

  loadOverview();
  loadAdmins();
  loadAudit(1);
  loadDbStats();
}

// Auto-logout exactly when the token expires (handles tab left open)
function startSessionWatcher() {
  const token = TOKEN();
  if (!token) return;
  const payload = decodeToken(token);
  if (!payload) {
    logout();
    return;
  }
  const msLeft = payload.exp * 1000 - Date.now();
  if (msLeft <= 0) {
    logout();
    return;
  }
  setTimeout(() => {
    toast('Your session has expired. Redirecting to login…', 'danger');
    setTimeout(logout, 1500);
  }, msLeft);
}

// Re-check token when the user switches back to this tab after being away
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    const token = TOKEN();
    if (!token) {
      logout();
      return;
    }
    const payload = decodeToken(token);
    if (!payload || Date.now() / 1000 > payload.exp) logout();
  }
});

/* ══════════════════════════════════════
   NAVIGATION
══════════════════════════════════════ */
const sectionTitles = {
  overview: 'Overview',
  admins: 'Admin accounts',
  audit: 'Audit log',
  database: 'Database',
};

function switchSection(id, el) {
  document.querySelectorAll('.section').forEach((s) => s.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.remove('active'));
  document.getElementById('section-' + id).classList.add('active');
  el.classList.add('active');
  document.getElementById('topbar-title').textContent = sectionTitles[id] || id;
  closeSidebar();
  portal.changed(id);
}

/* ══════════════════════════════════════
   TOAST
══════════════════════════════════════ */
function toast(msg, type = '') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = type ? 'show ' + type : 'show';
  clearTimeout(t._t);
  t._t = setTimeout(() => (t.className = ''), 3200);
}

/* ══════════════════════════════════════
   MODAL
══════════════════════════════════════ */
let _modalCallback = null;

function openModal(title, body, confirmLabel, type, cb) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').textContent = body;
  const btn = document.getElementById('modal-confirm-btn');
  btn.textContent = confirmLabel || 'Confirm';
  btn.className = 'btn ' + (type === 'danger' ? 'btn-danger' : 'btn-primary');
  _modalCallback = cb;
  document.getElementById('confirm-modal').classList.add('show');
}
function closeModal() {
  document.getElementById('confirm-modal').classList.remove('show');
  _modalCallback = null;
}
function confirmModal() {
  const action = _modalCallback;
  closeModal();
  if (action) action();
}
document.getElementById('confirm-modal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeModal();
});

/* ══════════════════════════════════════
   HELPERS
══════════════════════════════════════ */
function fmtDate(d) {
  if (!d) return '—';
  const dt = new Date(d);
  return (
    dt.toLocaleDateString('en-GB', {
      timeZone: 'Africa/Lusaka',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }) +
    ' ' +
    dt.toLocaleTimeString('en-GB', { timeZone: 'Africa/Lusaka', hour: '2-digit', minute: '2-digit' })
  );
}
function timeAgo(d) {
  if (!d) return '—';
  const sec = Math.floor((Date.now() - new Date(d)) / 1000);
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
  return Math.floor(sec / 86400) + 'd ago';
}
function actionLabel(action) {
  return esc(
    String(action)
      .toLowerCase()
      .replaceAll('_', ' ')
      .replace(/^./, (ch) => ch.toUpperCase()),
  );
}
function detailLabel(details) {
  const entries = Object.entries(details || {});
  if (!entries.length) return '—';
  const text = entries
    .map(
      ([k, v]) =>
        k.replace(/([A-Z])/g, ' $1').toLowerCase() + ' · ' + (typeof v === 'object' ? JSON.stringify(v) : v),
    )
    .join('  /  ');
  const label = details.title || details.heading || details.targetName || details.name;
  return label || text.length > 85
    ? `<details><summary>${esc(label || text.slice(0, 80) + '…')}</summary>${esc(text)}</details>`
    : esc(text);
}
function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ══════════════════════════════════════
   OVERVIEW
══════════════════════════════════════ */
async function loadOverview() {
  const stats = await apiFetch('/api/superadmin/db-stats');
  if (stats) {
    document.getElementById('stat-admins').textContent = stats.admins ?? 0;
    document.getElementById('stat-discussions').textContent = stats.discussions ?? 0;
    document.getElementById('stat-announcements').textContent = stats.announcements ?? 0;
    document.getElementById('stat-donations').textContent = stats.donations ?? 0;
    document.getElementById('stat-visits').textContent = stats.visits ?? 0;
    document.getElementById('stat-auditlogs').textContent = stats.auditLogs ?? 0;
  }

  // Recent 8 audit entries
  const audit = await apiFetch('/api/superadmin/audit?limit=8');
  const tbody = document.getElementById('overview-audit-body');
  if (!audit) return portal.unavailable('overview-audit-body');
  if (!audit.logs.length) {
    tbody.innerHTML =
      '<tr><td colspan="4" style="text-align:center;padding:24px;color:var(--muted)">No activity yet</td></tr>';
    return;
  }
  tbody.innerHTML = audit.logs
    .map(
      (l) => `
    <tr>
      <td><strong>${esc(l.adminName)}</strong></td>
      <td><span class="audit-action">${actionLabel(l.action)}</span></td>
      <td class="audit-details">${detailLabel(l.details)}</td>
      <td class="audit-ts">${timeAgo(l.createdAt)}</td>
    </tr>
  `,
    )
    .join('');
}

/* ══════════════════════════════════════
   ADMINS
══════════════════════════════════════ */
let _currentAdminId = null;

async function loadAdmins() {
  const admins = await apiFetch('/api/superadmin/admins');
  const tbody = document.getElementById('admins-body');
  const auditFilter = document.getElementById('audit-filter-admin');

  if (!admins) return portal.unavailable('admins-body');
  if (!admins.length) {
    tbody.innerHTML =
      '<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--muted)">No admins found</td></tr>';
    return;
  }

  // Populate audit filter dropdown
  const selectedAdmin = auditFilter.value;
  auditFilter.innerHTML =
    '<option value="">All Admins</option>' +
    admins.map((a) => `<option value="${a._id}">${esc(a.name)}</option>`).join('');

  if (Array.from(auditFilter.options).some((option) => option.value === selectedAdmin))
    auditFilter.value = selectedAdmin;

  tbody.innerHTML = admins
    .map((a) => {
      const isMe = a._id === _currentAdminId;
      const blocked = a.blocked;
      const roleBadge =
        a.role === 'superadmin'
          ? `<span class="badge badge-superadmin-sm">superadmin</span>`
          : `<span class="badge badge-admin">admin</span>`;
      const statusBadge = blocked
        ? `<span class="badge badge-blocked">Blocked</span>`
        : `<span class="badge badge-active">Active</span>`;

      return `
      <tr>
        <td><strong>${esc(a.name)}</strong>${isMe ? ' <span style="font-size:10px;color:var(--gold-text)">(you)</span>' : ''}</td>
        <td style="color:var(--muted)">${esc(a.email)}</td>
        <td>${roleBadge}</td>
        <td>${statusBadge}</td>
        <td class="audit-ts">${timeAgo(a.lastSeen)}</td>
        <td><span class="audit-action" style="font-size:10px">${actionLabel(a.lastAction || 'None')}</span></td>
        <td>
          <div class="actions-cell">
            ${
              !isMe
                ? `
              <button class="btn btn-sm ${blocked ? 'btn-success' : 'btn-danger'}"
                data-name="${esc(a.name)}" onclick="toggleBlock('${a._id}', this.dataset.name, ${blocked})">
                ${blocked ? 'Unblock' : 'Block'}
              </button>
              <button class="btn btn-sm btn-ghost"
                data-name="${esc(a.name)}" onclick="changeRole('${a._id}', this.dataset.name, '${a.role}')">
                ${a.role === 'superadmin' ? 'Demote' : 'Promote'}
              </button>
              <button class="btn btn-sm btn-danger"
                data-name="${esc(a.name)}" onclick="deleteAdmin('${a._id}', this.dataset.name)">
                Delete
              </button>
            `
                : '<span style="font-size:11px;color:var(--muted)">—</span>'
            }
          </div>
        </td>
      </tr>
    `;
    })
    .join('');
}

async function toggleBlock(id, name, currentlyBlocked) {
  const action = currentlyBlocked ? 'unblock' : 'block';
  openModal(
    `${action.charAt(0).toUpperCase() + action.slice(1)} ${name}?`,
    currentlyBlocked
      ? `${name} will regain access to the admin panel.`
      : `${name} will be suspended and cannot log in until unblocked.`,
    currentlyBlocked ? 'Unblock' : 'Block',
    currentlyBlocked ? 'primary' : 'danger',
    async () => {
      const res = await apiFetch(`/api/superadmin/admins/${id}/block`, {
        method: 'POST',
        body: JSON.stringify({ blocked: !currentlyBlocked }),
      });
      if (res) {
        toast(
          `${name} ${!currentlyBlocked ? 'blocked' : 'unblocked'} successfully`,
          !currentlyBlocked ? 'danger' : 'success',
        );
        loadAdmins();
        loadOverview();
        loadAudit(1);
      }
    },
  );
}

async function changeRole(id, name, currentRole) {
  const newRole = currentRole === 'superadmin' ? 'admin' : 'superadmin';
  openModal(
    `${newRole === 'superadmin' ? 'Promote' : 'Demote'} ${name}?`,
    newRole === 'superadmin'
      ? `${name} will become a Super Admin with full access including this panel.`
      : `${name} will be demoted to a regular admin.`,
    newRole === 'superadmin' ? 'Promote' : 'Demote',
    newRole === 'superadmin' ? 'primary' : 'danger',
    async () => {
      const res = await apiFetch(`/api/superadmin/admins/${id}/role`, {
        method: 'POST',
        body: JSON.stringify({ role: newRole }),
      });
      if (res) {
        toast(`${name} is now ${newRole}`, 'success');
        loadAdmins();
        loadOverview();
        loadAudit(1);
      }
    },
  );
}

async function deleteAdmin(id, name) {
  openModal(
    `Delete ${name}?`,
    `This will permanently remove ${name}'s account. Their audit history will remain. This cannot be undone.`,
    'Delete Account',
    'danger',
    async () => {
      const res = await apiFetch(`/api/superadmin/admins/${id}`, { method: 'DELETE' });
      if (res) {
        toast(`${name}'s account deleted`, 'danger');
        loadAdmins();
        loadOverview();
        loadAudit(1);
      }
    },
  );
}

/* ══════════════════════════════════════
   AUDIT LOG
══════════════════════════════════════ */
let _auditPage = 1;

async function loadAudit(page = 1) {
  _auditPage = page;
  const adminId = document.getElementById('audit-filter-admin')?.value || '';
  const action = document.getElementById('audit-filter-action')?.value || '';

  let url = `/api/superadmin/audit?page=${page}&limit=30`;
  if (adminId) url += `&adminId=${adminId}`;
  if (action) url += `&action=${encodeURIComponent(action)}`;

  const data = await apiFetch(url);
  const tbody = document.getElementById('audit-body');
  const pager = document.getElementById('audit-pagination');

  if (!data) return portal.unavailable('audit-body');
  if (!data.logs.length) {
    tbody.innerHTML =
      '<tr><td colspan="5" style="text-align:center;padding:32px;color:var(--muted)">No matching logs</td></tr>';
    pager.innerHTML = '';
    return;
  }

  tbody.innerHTML = data.logs
    .map(
      (l) => `
    <tr>
      <td>
        <strong>${esc(l.adminName)}</strong>
        <div style="font-size:11px;color:var(--muted)">${esc(l.adminEmail)}</div>
      </td>
      <td><span class="audit-action">${actionLabel(l.action)}</span></td>
      <td class="audit-details">${detailLabel(l.details)}</td>
      <td style="font-family:'DM Mono',monospace;font-size:11px;color:var(--muted)">${esc(l.ip || '—')}</td>
      <td class="audit-ts">${fmtDate(l.createdAt)}</td>
    </tr>
  `,
    )
    .join('');

  // Pagination
  const pages = data.pages;
  if (pages <= 1) {
    pager.innerHTML = '';
    return;
  }
  let html = `<span>Page ${page} of ${pages} &nbsp;·&nbsp; ${data.total} entries</span>`;
  html += `<button class="page-btn" onclick="loadAudit(${page - 1})" ${page === 1 ? 'disabled' : ''}>← Prev</button>`;
  for (let p = Math.max(1, page - 2); p <= Math.min(pages, page + 2); p++) {
    html += `<button class="page-btn ${p === page ? 'active' : ''}" onclick="loadAudit(${p})">${p}</button>`;
  }
  html += `<button class="page-btn" onclick="loadAudit(${page + 1})" ${page === pages ? 'disabled' : ''}>Next →</button>`;
  pager.innerHTML = html;
}

function clearAuditFilters() {
  document.getElementById('audit-filter-admin').value = '';
  document.getElementById('audit-filter-action').value = '';
  loadAudit(1);
}

/* ══════════════════════════════════════
   DATABASE MANAGER
   NOTE: `key` below must match both (a) the field name the backend
   returns from GET /api/superadmin/db-stats, and (b) what
   DELETE /api/superadmin/db/:collection accepts (that route
   lowercases whatever you send, so casing here is safe either way —
   what matters is matching the db-stats field for the count to
   display correctly).
══════════════════════════════════════ */
const COLLECTIONS = [
  ['discussions', 'Discussions', 'messages-square', 'Youth board posts'],
  ['announcements', 'Announcements', 'megaphone', 'Church notices'],
  ['donations', 'Donations', 'hand-heart', 'Giving records'],
  ['themes', 'Themes', 'book-open', 'Monthly reflections'],
  ['visits', 'Visits', 'calendar-check', 'Visitor submissions'],
  ['events', 'Events', 'calendar-days', 'Events and posters'],
  ['recaps', 'Recaps', 'images', 'Recaps and uploaded photos'],
  ['auditLogs', 'Audit logs', 'scroll-text', 'Administrator activity'],
];

async function loadDbStats() {
  const stats = await apiFetch('/api/superadmin/db-stats');
  if (!stats) return portal.unavailable('db-grid');
  document.getElementById('db-grid').innerHTML = COLLECTIONS.map(([key, label, icon, note]) => {
    const count = stats[key] ?? 0;
    const ageFilter = !['themes', 'events', 'recaps'].includes(key);
    return `<section class="db-card">
      <div class="db-card-header"><h3 class="db-card-title">${portal.mark(icon)}${label}</h3>
        <button class="icon-btn" onclick="loadDbStats()" aria-label="Refresh counts">${portal.mark('refresh-cw')}</button>
      </div>
      <div class="db-count">${count} <span>${count === 1 ? 'record' : 'records'}</span></div>
      <p class="db-note">${note}</p>
      <div class="db-actions">
        ${ageFilter ? `<input type="number" class="db-older-input" id="days-${key}" min="1" max="36500" step="1" aria-label="${label} older than this many days" placeholder="Age in days">` : ''}
        <button class="btn btn-sm btn-danger" onclick="clearCollection('${key}', '${label}')" ${count ? '' : 'disabled'}>${ageFilter ? 'Clear…' : 'Clear all…'}</button>
      </div>
      <p class="db-help">${ageFilter ? 'Enter an age to remove older records. Leaving it blank selects all records.' : 'Only full removal is available for this collection.'}</p>
    </section>`;
  }).join('');
}

async function clearCollection(key, label) {
  const daysInput = document.getElementById('days-' + key);
  if (daysInput && !daysInput.reportValidity()) return;
  const days = Number(daysInput?.value || 0);
  if (!Number.isInteger(days) || days < 0 || days > 36500) return;
  const scope = days > 0 ? `records older than ${days} ${days === 1 ? 'day' : 'days'}` : 'ALL records';

  openModal(
    `Clear ${label}?`,
    `You are about to permanently delete ${scope} from the ${label} collection. This cannot be undone.`,
    `Delete ${scope}`,
    'danger',
    async () => {
      let url = `/api/superadmin/db/${key}`;
      if (days > 0) url += `?olderThan=${days}`;

      const res = await apiFetch(url, { method: 'DELETE' });
      if (res) {
        toast(`Deleted ${res.deleted} record(s) from ${label}`, 'success');
        if (daysInput) daysInput.value = '';
        loadDbStats();
        loadOverview();
        loadAudit(1);
      }
    },
  );
}

/* ══════════════════════════════════════
   START
══════════════════════════════════════ */
init();
