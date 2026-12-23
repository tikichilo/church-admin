'use strict';

// Use stored URL, or auto-detect: empty string = same origin (works when served by Express/Render)
// Override via the Connect input in the topbar for remote/local dev use.
let API_URL = (localStorage.getItem('sda_admin_api') || '').replace(/\/+$/, '');
let deleteTargetId = null;
let deleteAnnId = null;
let deleteEventId = null;
let deleteRecapId = null;
let deleteGalleryId = null;
let allDonations = [];
let allDiscussions = [];
let allAnnouncements = [];
let allEvents = [];
let allRecaps = [];
let allGallery = [];
let allVisits = [];
let selectedEventPoster = null; // File or null
let selectedRecapFiles = []; // File[]
let selectedGalleryPhoto = null; // File or null

// Clear localhost URLs saved during local dev — they break the deployed app
if (
  !['localhost', '127.0.0.1'].includes(location.hostname) &&
  (API_URL.includes('localhost') || API_URL.includes('127.0.0.1'))
) {
  localStorage.removeItem('sda_admin_api');
  API_URL = '';
}

/* ══════════════ AUTH GUARD ══════════════ */
function getToken() {
  return localStorage.getItem('sda_admin_token') || '';
}

function logout() {
  localStorage.removeItem('sda_admin_token');
  localStorage.removeItem('sda_admin_user');
  window.location.href = 'login.html';
}

// Decode JWT payload locally (no network needed)
function decodeToken(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
}

// Verify token on load; redirect to login if missing or expired
async function checkAuth() {
  const token = getToken();
  if (!token) {
    window.location.href = 'login.html';
    return false;
  }

  // Check expiry locally before hitting the network
  const payload = decodeToken(token);
  if (!payload || Date.now() / 1000 > payload.exp) {
    logout();
    return false;
  }

  try {
    const res = await fetch(API_URL + '/api/auth/me', {
      headers: { Authorization: 'Bearer ' + token },
    });
    if (res.status === 401 || res.status === 403) {
      logout();
      return false;
    }
    if (!res.ok) throw new Error('Could not confirm session');
    const user = await res.json();

    // Show user name + avatar initial in sidebar footer
    const nameEl = document.getElementById('admin-user-name');
    const avatarEl = document.getElementById('admin-user-avatar');
    const displayName = user.name || user.email || 'Admin';
    if (nameEl) nameEl.textContent = displayName;
    if (avatarEl) avatarEl.textContent = displayName.charAt(0).toUpperCase();

    portal.identify(user);

    // Show Super Admin link only for superadmins
    if (user.role === 'superadmin') {
      const link = document.getElementById('superadmin-nav-link');
      const label = document.getElementById('superadmin-nav-label');
      if (link) link.style.display = 'flex';
      if (label) label.style.display = 'block';
    }

    return true;
  } catch (e) {
    // Only initialise the dashboard after server verification.
    toast('Could not verify the session. Check your connection and reload.', 'danger');
    return false;
  }
}

// Auto-logout exactly when the token expires (handles tab left open)
function startSessionWatcher() {
  const token = getToken();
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
    const token = getToken();
    if (!token) {
      logout();
      return;
    }
    const payload = decodeToken(token);
    if (!payload || Date.now() / 1000 > payload.exp) logout();
  }
});

/* ══════════════ INIT ══════════════ */
document.addEventListener('DOMContentLoaded', async () => {
  el('api-url-input').value = API_URL;
  el('settings-api-url').value = API_URL;
  const authed = await checkAuth();
  if (!authed) {
    el('status-text').textContent = 'Offline';
    return;
  }
  startSessionWatcher();
  el('event-date').min = portal.today();
  setupCharCounters();
  setupImagePreviews();
  initVisitsClearAll();
  await checkStatus(); // wait for connection check before loading data
  loadAll();
});

/* ══════════════ NAVIGATION ══════════════ */
function showPage(name) {
  const page = el('page-' + name);
  const link = document.querySelector('[data-page="' + name + '"]');
  if (!page || !link) return;
  document.querySelectorAll('.page.active,.nav-item.active').forEach((node) => node.classList.remove('active'));
  page.classList.add('active');
  link.classList.add('active');
  el('page-title').textContent = link.textContent.trim();
  closeSidebar();
  portal.changed(name);
}

/* ══════════════ API ══════════════ */
// Supports both JSON bodies (plain object) and multipart uploads (FormData).
// Pass options.body as a FormData instance for file uploads — the
// Content-Type header is intentionally omitted so the browser can set
// the correct multipart boundary itself.
async function apiFetch(path, options = {}, _retry = true) {
  try {
    const isFormData = options.body instanceof FormData;
    const headers = { Authorization: 'Bearer ' + getToken() };
    if (!isFormData) headers['Content-Type'] = 'application/json';

    const res = await fetch(API_URL + path, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
    });
    // If unauthorized, token is missing or expired — redirect to login
    if (res.status === 401) {
      toast('Session expired. Redirecting to login…', 'danger');
      setTimeout(() => logout(), 1500);
      return null;
    }
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      console.error('apiFetch', options.method || 'GET', path, res.status, errBody);
      // Show the server's actual error message when available (e.g. bad file type)
      if (errBody && errBody.error) toast(errBody.error, 'danger');
      // Render free tier returns 502/503 while spinning up — retry once after 4s
      if (_retry && !options.method && (res.status === 502 || res.status === 503)) {
        console.warn('Server warming up, retrying in 4s…');
        toast('Server waking up, retrying…', 'info');
        await new Promise((r) => setTimeout(r, 4000));
        return apiFetch(path, options, false);
      }
      return null;
    }
    return await res.json();
  } catch (e) {
    console.error('apiFetch network error', path, e.message);
    // Network error — also retry once (handles Render cold start TCP timeout)
    if (_retry && !options.method) {
      console.warn('Network error, retrying in 4s…');
      toast('Connection issue, retrying…', 'info');
      await new Promise((r) => setTimeout(r, 4000));
      return apiFetch(path, options, false);
    }
    return null;
  }
}

/* ══════════════ STATUS ══════════════ */
async function checkStatus() {
  const dot = el('status-dot');
  const text = el('status-text');
  dot.className = 'status-dot offline';
  text.textContent = 'Checking…';
  const data = await apiFetch('/api/fund', {}, false); // no retry here, loadAll handles it
  if (data !== null) {
    dot.className = 'status-dot';
    text.textContent = 'Connected';
  } else {
    dot.className = 'status-dot offline';
    text.textContent = 'Offline';
  }
}

/* ══════════════ LOAD ALL ══════════════ */
async function loadAll() {
  // If status is offline, wait for server to come up before hammering all endpoints
  const dot = el('status-dot');
  if (dot && dot.classList.contains('offline')) {
    await new Promise((r) => setTimeout(r, 2000));
  }
  await Promise.all([
    loadFund(),
    loadDonations(),
    loadDiscussions(),
    loadTheme(),
    loadAnnouncements(),
    loadGallery(),
    loadEvents(),
    loadRecaps(),
    loadVisits(),
  ]);
}

/* ══════════════ FUND ══════════════ */
async function loadFund() {
  const data = await apiFetch('/api/fund');
  if (!data) return;
  const raised = data.raised || 0;
  const goal = data.goal || 1;
  const donors = data.donors || 0;
  const pct = Math.min(Math.round((raised / goal) * 100), 100);
  const fmt = (n) => 'ZMW ' + n.toLocaleString('en-GB', { maximumFractionDigits: 2 });

  el('dash-raised').textContent = fmt(raised);
  el('dash-goal').textContent = fmt(goal);
  el('dash-donors').textContent = donors.toLocaleString();
  el('dash-pct').textContent = pct + '%';
  el('dash-bar').style.setProperty('--pct', pct + '%');
  el('dash-bar').setAttribute('aria-label', pct + '% of the building fund goal');

  el('fund-raised-display').textContent = fmt(raised);
  el('fund-goal-display').textContent = fmt(goal);
  el('fund-donors-display').textContent = donors.toLocaleString();
  el('fund-pct-display').textContent = pct + '%';
  el('fund-bar-display').style.width = pct + '%';
  el('fund-goal-input').placeholder = goal;
}

async function updateFundGoal() {
  const val = parseFloat(el('fund-goal-input').value);
  if (!Number.isFinite(val) || val <= 0 || val > 1e9) {
    toast('Enter a valid goal amount', 'danger');
    return;
  }
  const res = await apiFetch('/api/fund/goal', { method: 'POST', body: JSON.stringify({ goal: val }) });
  if (res && res.success) {
    toast('Fund goal updated!', 'success');
    loadFund();
  } else {
    toast('Update failed — check server connection', 'danger');
  }
}

/* ══════════════ DONATIONS ══════════════ */
async function loadDonations() {
  const data = await apiFetch('/api/donations');
  if (!Array.isArray(data)) {
    ['donations-count'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('donations-tbody', 'dash-recent-donations');
  }
  allDonations = data;
  el('donations-count').textContent = allDonations.length + ' records';
  renderDonationsTable(allDonations);
  renderRecentDonations(allDonations.slice(0, 5));
}

function renderDonationsTable(list) {
  const tbody = el('donations-tbody');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2a10 10 0 1 0 0 20A10 10 0 0 0 12 2zM8 12h8M12 8v8"/></svg><p>No donations yet</p></div></td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map((d, i) => {
      const date = new Date(d.createdAt);
      return `<tr>
      <td style="color:var(--muted); font-size:12px;">#${i + 1}</td>
      <td><strong style="color:var(--success);">${esc(d.currency || 'ZMW')} ${Number(d.amount).toLocaleString('en-GB', { maximumFractionDigits: 2 })}</strong></td>
      <td><span class="badge badge-gold">${esc(d.currency || 'ZMW')}</span></td>
      <td>${date.toLocaleDateString('en-GB', { timeZone: 'Africa/Lusaka', day: '2-digit', month: 'short', year: 'numeric' })}</td>
      <td style="color:var(--muted);">${date.toLocaleTimeString('en-GB', { timeZone: 'Africa/Lusaka', hour: '2-digit', minute: '2-digit' })}</td>
    </tr>`;
    })
    .join('');
}

function renderRecentDonations(list) {
  const wrap = el('dash-recent-donations');
  if (!list.length) {
    wrap.innerHTML = '<div class="empty-state"><p>No donations yet</p></div>';
    return;
  }
  wrap.innerHTML = `<table style="width:100%;"><thead><tr><th>Amount</th><th>Date</th></tr></thead><tbody>${list
    .map((d) => {
      const date = new Date(d.createdAt);
      return `<tr><td><strong style="color:var(--success);">${esc(d.currency || 'ZMW')} ${Number(d.amount).toLocaleString('en-GB', { maximumFractionDigits: 2 })}</strong></td><td style="color:var(--muted); font-size:12px;">${date.toLocaleDateString('en-GB', { timeZone: 'Africa/Lusaka', day: '2-digit', month: 'short' })}</td></tr>`;
    })
    .join('')}</tbody></table>`;
}

/* ══════════════ DISCUSSIONS ══════════════ */
async function loadDiscussions() {
  const data = await apiFetch('/api/discussions');
  if (!Array.isArray(data)) {
    ['disc-count', 'dash-discussions'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('discussions-list', 'dash-recent-discussions');
  }
  allDiscussions = data;
  el('disc-count').textContent = allDiscussions.length + ' posts';
  el('dash-discussions').textContent = allDiscussions.length.toLocaleString();
  renderDiscussions(allDiscussions);
  renderRecentDiscussions(allDiscussions.slice(0, 3));
}

function renderDiscussions(list) {
  const wrap = el('discussions-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><p>No discussions yet</p></div>`;
    return;
  }
  wrap.innerHTML = list
    .map((d) => {
      const initials = (d.name || 'Guest')
        .split(' ')
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .slice(0, 2);
      const date = new Date(d.createdAt).toLocaleDateString('en-GB', {
        timeZone: 'Africa/Lusaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      return `<div class="disc-row">
      <div class="disc-avatar">${esc(initials)}</div>
      <div style="flex:1; min-width:0;">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="disc-title">${esc(d.title)}</span>
          <span class="badge badge-blue">${esc(d.category)}</span>
        </div>
        <div class="disc-meta">${esc(d.name)} · ${date} · ${d.likes || 0} likes</div>
        <div class="disc-body-preview">${esc(d.body).slice(0, 120)}${d.body.length > 120 ? '…' : ''}</div>
      </div>
      <div class="disc-actions">
        <button class="btn btn-sm btn-danger" onclick="openDeleteModal('${d._id}')">Delete</button>
      </div>
    </div>`;
    })
    .join('');
}

function renderRecentDiscussions(list) {
  const wrap = el('dash-recent-discussions');
  if (!list.length) {
    wrap.innerHTML = '<div class="empty-state"><p>No discussions yet</p></div>';
    return;
  }
  wrap.innerHTML = list
    .map((d) => {
      const initials = (d.name || 'Guest')
        .split(' ')
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .slice(0, 2);
      return `<div class="disc-row">
      <div class="disc-avatar" style="width:32px;height:32px;font-size:11px;">${esc(initials)}</div>
      <div style="flex:1; min-width:0;">
        <div class="disc-title" style="font-size:13px;">${esc(d.title)}</div>
        <div class="disc-meta">${esc(d.name)} · <span class="badge badge-blue" style="font-size:10px;">${esc(d.category)}</span></div>
      </div>
    </div>`;
    })
    .join('');
}

/* ══════════════ THEME OF THE MONTH ══════════════ */
async function loadTheme() {
  const theme = await apiFetch('/api/theme');
  if (theme) {
    el('theme-heading').value = theme.heading || '';
    el('theme-ref').value = theme.ref || '';
    el('theme-body').value = theme.body || '';
    portal.updatePreviews();
  }
}

async function saveTheme() {
  const payload = {
    heading: el('theme-heading').value.trim(),
    ref: el('theme-ref').value.trim(),
    body: el('theme-body').value.trim(),
  };
  if (!payload.heading) {
    toast('Theme heading is required', 'danger');
    return;
  }
  const res = await apiFetch('/api/theme', { method: 'POST', body: JSON.stringify(payload) });
  if (res && res.success) {
    toast('Theme of the Month saved!', 'success');
  } else {
    toast('Save failed — check server connection', 'danger');
  }
}

/* ══════════════ ANNOUNCEMENTS ══════════════ */
async function loadAnnouncements() {
  const data = await apiFetch('/api/announcements');
  if (!Array.isArray(data)) {
    ['ann-count-badge', 'dash-ann-count'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('ann-list', 'ann-ticker-preview');
  }
  allAnnouncements = data;
  el('ann-count-badge').textContent = allAnnouncements.length + ' active';
  el('dash-ann-count').textContent = allAnnouncements.length.toLocaleString();
  renderAnnouncementsList(allAnnouncements);
  renderTickerPreview(allAnnouncements);
}

function renderTickerPreview(list) {
  const preview = el('ann-ticker-preview');
  if (!list.length) {
    preview.textContent = 'No announcements set';
    return;
  }
  preview.textContent = list.map((a) => '· ' + (a.title ? a.title + ': ' : '') + a.text).join('   ');
}

function renderAnnouncementsList(list) {
  const wrap = el('ann-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><p>No announcements yet. Add one above.</p></div>`;
    return;
  }
  wrap.innerHTML = list
    .map((a) => {
      const until = a.expiresAt
        ? new Date(a.expiresAt).toLocaleDateString('en-GB', { dateStyle: 'medium', timeZone: 'Africa/Lusaka' })
        : '';
      const reactionSummary = a.reactions
        ? `Amen ${a.reactions.amen || 0} · Love ${a.reactions.love || 0} · Praise ${a.reactions.praise || 0}`
        : '';
      return `<div class="ann-row">
      <div class="ann-dot"></div>
      <div class="ann-text">
        ${a.title ? `<strong>${esc(a.title)}</strong> — ` : ''}${esc(a.text)}
        ${until ? `<div class="item-meta">Visible until ${until}</div>` : ''}
        ${reactionSummary ? `<div style="font-size:11px; color:var(--muted); margin-top:2px;">${reactionSummary}</div>` : ''}
      </div>
      <span class="badge badge-blue" style="margin-right:8px;">${esc(a.category || 'general')}</span>
      <div class="ann-actions">
        <button class="btn btn-sm btn-danger" onclick="openDeleteAnnModal('${a._id}')">Remove</button>
      </div>
    </div>`;
    })
    .join('');
}

async function addAnnouncement() {
  const title = el('ann-title').value.trim();
  const text = el('ann-text').value.trim();
  const category = el('ann-category').value.trim();
  if (!text) {
    toast('Announcement text is required', 'danger');
    return;
  }
  if (el('ann-expires').validity.badInput) {
    el('ann-expires').reportValidity();
    return;
  }
  const payload = { text };
  const expiry = el('ann-expires');
  expiry.min = portal.today();
  if (!expiry.reportValidity()) return;
  if (expiry.value) payload.expiresAt = new Date(expiry.value + 'T23:59:59.999+02:00').toISOString();
  if (title) payload.title = title;
  if (category) payload.category = category;
  const submit = document.querySelector('#page-announcements .btn-primary');
  if (submit.disabled) return;
  submit.disabled = true;
  const res = await apiFetch('/api/announcements', { method: 'POST', body: JSON.stringify(payload) });
  submit.disabled = false;
  if (res && res.success) {
    toast('Announcement added!', 'success');
    document.querySelector('[data-filter="ann-list"]').value = '';
    el('ann-title').value = '';
    el('ann-text').value = '';
    el('ann-category').value = '';
    expiry.value = '';
    portal.updatePreviews();
    updateAnnCharCounter();
    loadAnnouncements();
  } else {
    toast('Failed to add — check server connection', 'danger');
  }
}

function openDeleteAnnModal(id) {
  deleteAnnId = id;
  const ann = allAnnouncements.find((a) => a._id === id);
  el('delete-ann-text').textContent = ann ? ann.text : id;
  el('delete-ann-modal').classList.add('open');
}
function closeDeleteAnnModal() {
  deleteAnnId = null;
  el('delete-ann-modal').classList.remove('open');
}
async function confirmDeleteAnn() {
  if (!deleteAnnId) return;
  const res = await apiFetch('/api/announcements/' + deleteAnnId, { method: 'DELETE' });
  closeDeleteAnnModal();
  if (res && res.success) {
    toast('Announcement removed', 'success');
    loadAnnouncements();
  } else {
    toast('Delete failed — check server connection', 'danger');
  }
}

/* ══════════════ GALLERY ══════════════ */
const GALLERY_CATEGORY_LABELS = {
  worship: 'Worship',
  youth: 'Youth',
  community: 'Community',
  baptism: 'Baptism',
  events: 'Events',
};

// Gallery photo URLs are full Cloudinary URLs, same pattern as event
// posters and recap images — API_URL prefix only matters for any
// legacy local paths left over from before Cloudinary was wired in.
function galleryImgUrl(imageUrl) {
  if (!imageUrl) return '';
  return /^https?:\/\//.test(imageUrl) ? imageUrl : API_URL + imageUrl;
}

async function loadGallery() {
  const data = await apiFetch('/api/gallery');
  if (!Array.isArray(data)) {
    ['gallery-count-badge'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('gallery-list');
  }
  allGallery = data;
  el('gallery-count-badge').textContent = allGallery.length + ' photos';
  renderGalleryList(allGallery);
}

function renderGalleryList(list) {
  const wrap = el('gallery-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg><p>No gallery photos yet. Add one above!</p></div>`;
    return;
  }
  wrap.innerHTML = list
    .map((p) => {
      const date = new Date(p.createdAt).toLocaleDateString('en-GB', {
        timeZone: 'Africa/Lusaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      return `<div class="item-row">
      <div class="item-thumb">${p.imageUrl ? `<img src="${esc(galleryImgUrl(p.imageUrl))}" style="width:60px;height:60px;border-radius:8px;object-fit:cover;" alt="" onerror="this.parentElement.innerHTML=portal.mark('image')"/>` : portal.mark('image')}</div>
      <div style="flex:1; min-width:0;">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="item-title">${esc(p.title)}</span>
          <span class="badge badge-blue">${esc(GALLERY_CATEGORY_LABELS[p.category] || p.category)}</span>
        </div>
        <div class="item-meta">${date}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-sm btn-danger" onclick="openDeleteGalleryModal('${p._id}')">Delete</button>
      </div>
    </div>`;
    })
    .join('');
}

async function addGalleryPhoto() {
  const title = el('gallery-title').value.trim();
  const category = el('gallery-category').value;

  if (!title) {
    toast('Photo title is required', 'danger');
    return;
  }
  if (!selectedGalleryPhoto) {
    toast('A photo is required', 'danger');
    return;
  }

  const formData = new FormData();
  formData.append('title', title);
  formData.append('category', category);
  formData.append('photo', selectedGalleryPhoto);

  const btn = el('gallery-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Adding…';
  const res = await apiFetch('/api/gallery', { method: 'POST', body: formData });
  btn.disabled = false;
  btn.textContent = 'Add photo';

  if (res && res.success) {
    toast('Gallery photo added!', 'success');
    document.querySelector('[data-filter="gallery-list"]').value = '';
    el('gallery-title').value = '';
    el('gallery-category').value = 'worship';
    clearGalleryPhoto();
    loadGallery();
  } else {
    toast('Add failed — check server connection', 'danger');
  }
}

function openDeleteGalleryModal(id) {
  deleteGalleryId = id;
  const p = allGallery.find((x) => x._id === id);
  el('delete-gallery-title').textContent = p ? p.title : id;
  el('delete-gallery-modal').classList.add('open');
}
function closeDeleteGalleryModal() {
  deleteGalleryId = null;
  el('delete-gallery-modal').classList.remove('open');
}
async function confirmDeleteGallery() {
  if (!deleteGalleryId) return;
  const res = await apiFetch('/api/gallery/' + deleteGalleryId, { method: 'DELETE' });
  closeDeleteGalleryModal();
  if (res && res.success) {
    toast('Gallery photo deleted', 'success');
    loadGallery();
  } else {
    toast('Delete failed — check server connection', 'danger');
  }
}

/* ══════════════ EVENTS ══════════════ */
// Event posters are now full Cloudinary URLs (https://res.cloudinary.com/...).
// The API_URL prefix only applies to legacy local /uploads/... paths from
// before the Cloudinary migration, if any still exist in the database.
function eventImgUrl(posterUrl) {
  if (!posterUrl) return '';
  return /^https?:\/\//.test(posterUrl) ? posterUrl : API_URL + posterUrl;
}

async function loadEvents() {
  const data = await apiFetch('/api/events');
  if (!Array.isArray(data)) {
    ['events-count-badge', 'dash-events-count'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('events-list', 'dash-events');
  }
  allEvents = data;
  el('events-count-badge').textContent = allEvents.length + ' events';
  el('dash-events-count').textContent = allEvents.length.toLocaleString();
  portal.calendar(allEvents);
  renderEventsList(allEvents);
}

function renderEventsList(list) {
  const wrap = el('events-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg><p>No upcoming events. Add one above!</p></div>`;
    return;
  }
  wrap.innerHTML = list
    .map((ev) => {
      const date = new Date(ev.date).toLocaleDateString('en-GB', {
        timeZone: 'Africa/Lusaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      return `<div class="item-row">
      <div class="item-thumb">${ev.posterUrl ? `<img src="${esc(eventImgUrl(ev.posterUrl))}" style="width:60px;height:60px;border-radius:8px;object-fit:cover;" alt="" onerror="this.parentElement.innerHTML=portal.mark('calendar-days')"/>` : portal.mark('calendar-days')}</div>
      <div style="flex:1; min-width:0;">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="item-title">${esc(ev.title)}</span>
          ${ev.featured ? '<span class="badge badge-gold">Featured</span>' : ''}
        </div>
        <div class="item-meta">${date}${ev.time ? ' · ' + esc(ev.time) : ''}${ev.location ? ' · ' + esc(ev.location) : ''}</div>
        ${ev.info ? `<div class="item-preview">${esc(ev.info).slice(0, 100)}${ev.info.length > 100 ? '…' : ''}</div>` : ''}
      </div>
      <div class="item-actions">
        ${!ev.featured ? `<button class="btn btn-sm btn-gold" onclick="featureEvent('${ev._id}')">Feature</button>` : ''}
        <button class="btn btn-sm btn-danger" onclick="openDeleteEventModal('${ev._id}')">Delete</button>
      </div>
    </div>`;
    })
    .join('');
}

async function addEvent() {
  const title = el('event-title').value.trim();
  const date = el('event-date').value;
  const time = el('event-time').value.trim();
  const location = el('event-location').value.trim();
  const info = el('event-info').value.trim();

  if (!title || !date) {
    toast('Title and date are required', 'danger');
    return;
  }

  const formData = new FormData();
  formData.append('title', title);
  // Both servers filter events by the current instant. Keep date-only events
  // listed through the selected calendar day in Zambia.
  if (!el('event-date').reportValidity()) return;
  if (date < portal.today()) {
    toast('Choose today or a future date.', 'danger');
    return;
  }
  formData.append('date', new Date(date + 'T23:59:59.999+02:00').toISOString());
  formData.append('time', time);
  formData.append('location', location);
  formData.append('info', info);
  if (selectedEventPoster) formData.append('poster', selectedEventPoster);

  const btn = el('event-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Adding…';
  const res = await apiFetch('/api/events', { method: 'POST', body: formData });
  btn.disabled = false;
  btn.textContent = 'Add event';

  if (res && res.success) {
    toast('Event added!', 'success');
    document.querySelector('[data-filter="events-list"]').value = '';
    ['event-title', 'event-time', 'event-location', 'event-info'].forEach((id) => (el(id).value = ''));
    el('event-date').value = '';
    clearEventPoster();
    loadEvents();
  } else {
    toast('Add failed — check server connection', 'danger');
  }
}

async function featureEvent(id) {
  const res = await apiFetch('/api/events/' + id + '/feature', { method: 'PATCH' });
  if (res && res.success) {
    toast('Event set as featured!', 'success');
    loadEvents();
  } else {
    toast('Failed — check server connection', 'danger');
  }
}

function openDeleteEventModal(id) {
  deleteEventId = id;
  const ev = allEvents.find((e) => e._id === id);
  el('delete-event-title').textContent = ev ? ev.title : id;
  el('delete-event-modal').classList.add('open');
}
function closeDeleteEventModal() {
  deleteEventId = null;
  el('delete-event-modal').classList.remove('open');
}
async function confirmDeleteEvent() {
  if (!deleteEventId) return;
  const res = await apiFetch('/api/events/' + deleteEventId, { method: 'DELETE' });
  closeDeleteEventModal();
  if (res && res.success) {
    toast('Event deleted', 'success');
    loadEvents();
  } else {
    toast('Delete failed — check server connection', 'danger');
  }
}

/* ══════════════ EVENT RECAPS ══════════════ */
function recapImgUrl(imagePath) {
  if (!imagePath) return '';
  return /^https?:\/\//.test(imagePath) ? imagePath : API_URL + imagePath;
}

async function loadRecaps() {
  const data = await apiFetch('/api/recaps');
  if (!Array.isArray(data)) {
    ['recaps-count-badge'].forEach((id) => (el(id).textContent = '—'));
    return portal.unavailable('recaps-list');
  }
  allRecaps = data;
  el('recaps-count-badge').textContent = allRecaps.length + ' recaps';
  renderRecapsList(allRecaps);
}

function renderRecapsList(list) {
  const wrap = el('recaps-list');
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg><p>No recaps yet. Publish one above!</p></div>`;
    return;
  }
  wrap.innerHTML = list
    .map((r) => {
      const cover = (r.images && r.images[0]) || '';
      return `<div class="item-row">
      <div class="item-thumb">${cover ? `<img src="${esc(recapImgUrl(cover))}" style="width:60px;height:60px;border-radius:8px;object-fit:cover;" alt="" onerror="this.parentElement.innerHTML=portal.mark('image')"/>` : portal.mark('image')}</div>
      <div style="flex:1; min-width:0;">
        <div class="item-title">${esc(r.title)}</div>
        <div class="item-meta">${new Date(r.createdAt).toLocaleDateString('en-GB', { timeZone: 'Africa/Lusaka', day: '2-digit', month: 'short', year: 'numeric' })} · ${(r.images || []).length} image${(r.images || []).length === 1 ? '' : 's'}</div>
        ${r.description ? `<div class="item-preview">${esc(r.description).slice(0, 100)}${r.description.length > 100 ? '…' : ''}</div>` : ''}
      </div>
      <div class="item-actions">
        <button class="btn btn-sm btn-danger" onclick="openDeleteRecapModal('${r._id}')">Delete</button>
      </div>
    </div>`;
    })
    .join('');
}

async function addRecap() {
  const title = el('recap-title').value.trim();
  const description = el('recap-description').value.trim();

  if (!title) {
    toast('Recap title is required', 'danger');
    return;
  }
  if (!selectedRecapFiles.length) {
    toast('At least one image is required', 'danger');
    return;
  }
  if (selectedRecapFiles.length > 10) {
    toast('Max 10 images per recap', 'danger');
    return;
  }

  const formData = new FormData();
  formData.append('title', title);
  formData.append('description', description);
  selectedRecapFiles.forEach((f) => formData.append('images', f));

  const btn = el('recap-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Publishing…';
  const res = await apiFetch('/api/recaps', { method: 'POST', body: formData });
  btn.disabled = false;
  btn.textContent = 'Publish recap';

  if (res && res.success) {
    toast('Recap published!', 'success');
    document.querySelector('[data-filter="recaps-list"]').value = '';
    el('recap-title').value = '';
    el('recap-description').value = '';
    clearRecapFiles();
    loadRecaps();
  } else {
    toast('Publish failed — check server connection', 'danger');
  }
}

function openDeleteRecapModal(id) {
  deleteRecapId = id;
  const r = allRecaps.find((x) => x._id === id);
  el('delete-recap-title').textContent = r ? r.title : id;
  el('delete-recap-modal').classList.add('open');
}
function closeDeleteRecapModal() {
  deleteRecapId = null;
  el('delete-recap-modal').classList.remove('open');
}
async function confirmDeleteRecap() {
  if (!deleteRecapId) return;
  const res = await apiFetch('/api/recaps/' + deleteRecapId, { method: 'DELETE' });
  closeDeleteRecapModal();
  if (res && res.success) {
    toast('Recap deleted', 'success');
    loadRecaps();
  } else {
    toast('Delete failed — check server connection', 'danger');
  }
}

/* ══════════════ IMAGE PREVIEWS (before upload) ══════════════ */
const MAX_IMAGE_MB = 5;
const ALLOWED_IMAGE_RE = /\.(jpe?g|png|webp|heic|heif)$/i;

function humanFileSize(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
}

function setupImagePreviews() {
  const posterInput = el('event-poster');
  if (posterInput) {
    posterInput.addEventListener('change', (e) => {
      const file = e.target.files[0] || null;
      if (file && !ALLOWED_IMAGE_RE.test(file.name)) {
        toast('Unsupported file type — use JPG, PNG, WEBP, or HEIC/HEIF', 'danger');
        clearEventPoster();
        return;
      }
      if (file && file.size > MAX_IMAGE_MB * 1024 * 1024) {
        toast(`"${file.name}" is over ${MAX_IMAGE_MB}MB`, 'danger');
        clearEventPoster();
        return;
      }
      selectedEventPoster = file;
      renderEventPosterPreview();
    });
  }

  const galleryInput = el('gallery-photo');
  if (galleryInput) {
    galleryInput.addEventListener('change', (e) => {
      const file = e.target.files[0] || null;
      if (file && !ALLOWED_IMAGE_RE.test(file.name)) {
        toast('Unsupported file type — use JPG, PNG, WEBP, or HEIC/HEIF', 'danger');
        clearGalleryPhoto();
        return;
      }
      if (file && file.size > MAX_IMAGE_MB * 1024 * 1024) {
        toast(`"${file.name}" is over ${MAX_IMAGE_MB}MB`, 'danger');
        clearGalleryPhoto();
        return;
      }
      selectedGalleryPhoto = file;
      renderGalleryPhotoPreview();
    });
  }

  const recapInput = el('recap-images');
  if (recapInput) {
    recapInput.addEventListener('change', (e) => {
      const incoming = Array.from(e.target.files);
      for (const file of incoming) {
        if (selectedRecapFiles.length >= 10) {
          toast('Max 10 images per recap — extra files skipped', 'danger');
          break;
        }
        if (!ALLOWED_IMAGE_RE.test(file.name)) {
          toast(`Skipped "${file.name}" — unsupported type`, 'danger');
          continue;
        }
        if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
          toast(`Skipped "${file.name}" — over ${MAX_IMAGE_MB}MB`, 'danger');
          continue;
        }
        const isDupe = selectedRecapFiles.some(
          (f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified,
        );
        if (!isDupe) selectedRecapFiles.push(file);
      }
      syncRecapInputFiles();
      renderRecapPreview();
    });
  }
}

// Selecting files a second time replaces the browser's native FileList,
// so we rebuild it via DataTransfer to keep everything picked so far —
// this is what lets you add images across a few separate selections
// and still see (and remove) all of them before hitting Publish.
function syncRecapInputFiles() {
  const dt = new DataTransfer();
  selectedRecapFiles.forEach((f) => dt.items.add(f));
  el('recap-images').files = dt.files;
}

function renderEventPosterPreview() {
  const wrap = el('event-poster-preview');
  if (!selectedEventPoster) {
    wrap.innerHTML = '';
    return;
  }
  const url = URL.createObjectURL(selectedEventPoster);
  wrap.innerHTML = `<div class="preview-thumb">
    <img src="${url}" alt="Photo preview" onerror="window.URL.revokeObjectURL(this.src); this.alt='Preview unavailable';" onload="window.URL.revokeObjectURL(this.src)"/>
    <button type="button" class="preview-remove" aria-label="Remove selected image" onclick="clearEventPoster()">✕</button>
    <span class="preview-name">${esc(selectedEventPoster.name)}</span>
  </div>`;
}

function clearEventPoster() {
  selectedEventPoster = null;
  el('event-poster').value = '';
  el('event-poster-preview').innerHTML = '';
}

function renderGalleryPhotoPreview() {
  const wrap = el('gallery-photo-preview');
  if (!selectedGalleryPhoto) {
    wrap.innerHTML = '';
    return;
  }
  const url = URL.createObjectURL(selectedGalleryPhoto);
  wrap.innerHTML = `<div class="preview-thumb">
    <img src="${url}" alt="Photo preview" onerror="window.URL.revokeObjectURL(this.src); this.alt='Preview unavailable';" onload="window.URL.revokeObjectURL(this.src)"/>
    <button type="button" class="preview-remove" aria-label="Remove selected image" onclick="clearGalleryPhoto()">✕</button>
    <span class="preview-name">${esc(selectedGalleryPhoto.name)}</span>
  </div>`;
}

function clearGalleryPhoto() {
  selectedGalleryPhoto = null;
  el('gallery-photo').value = '';
  el('gallery-photo-preview').innerHTML = '';
}

function renderRecapPreview() {
  const wrap = el('recap-images-preview');
  const count = el('recap-images-count');

  if (!selectedRecapFiles.length) {
    wrap.innerHTML = '';
    count.textContent = '';
    return;
  }

  wrap.innerHTML = selectedRecapFiles
    .map((f, i) => {
      const url = URL.createObjectURL(f);
      return `<div class="preview-thumb">
      <img src="${url}" alt="Photo preview" onerror="window.URL.revokeObjectURL(this.src); this.alt='Preview unavailable';" onload="window.URL.revokeObjectURL(this.src)"/>
      <button type="button" class="preview-remove" aria-label="Remove selected image" onclick="removeRecapFile(${i})">✕</button>
      <span class="preview-name">${esc(f.name)}</span>
    </div>`;
    })
    .join('');

  count.textContent = `${selectedRecapFiles.length} / 10 selected`;
  count.classList.toggle('warn', selectedRecapFiles.length >= 10);
}

function removeRecapFile(index) {
  selectedRecapFiles.splice(index, 1);
  syncRecapInputFiles();
  renderRecapPreview();
}

function clearRecapFiles() {
  selectedRecapFiles = [];
  syncRecapInputFiles();
  renderRecapPreview();
}

/* ══════════════ VISITS ══════════════ */
async function loadVisits() {
  const data = await apiFetch('/api/visits?upcoming=true');
  if (!Array.isArray(data)) {
    ['visits-count', 'dash-visits'].forEach((id) => (el(id).textContent = '—'));
    el('visits-clear-all').disabled = true;
    return portal.unavailable('visits-tbody');
  }
  allVisits = data;
  el('visits-count').textContent = allVisits.length + ' submissions';
  renderVisitsTable(allVisits);
}

function renderVisitsTable(list) {
  el('dash-visits').textContent = list.length.toLocaleString();
  el('visits-clear-all').disabled = !list.length;
  const tbody = el('visits-tbody');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg><p>No upcoming visit submissions</p></div></td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map((v) => {
      const id = v._id || v.id;
      const visitDate = new Date(v.date).toLocaleDateString('en-GB', {
        timeZone: 'Africa/Lusaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      const submitted = new Date(v.createdAt).toLocaleDateString('en-GB', {
        timeZone: 'Africa/Lusaka',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
      const phone = v.phone
        ? `<a href="tel:${esc(v.phone)}" style="color:inherit; text-decoration:underline;">${esc(v.phone)}</a>`
        : '—';
      return `<tr data-visit-id="${esc(id)}">
      <td><strong>${visitDate}</strong></td>
      <td><span class="badge badge-blue">${esc(v.service)}</span></td>
      <td>${esc(v.time || '—')}</td>
      <td>${esc(v.name || 'Anonymous')}</td>
      <td>${phone}</td>
      <td style="color:var(--muted); font-size:12px;">${submitted}</td>
      <td><button class="btn btn-danger btn-sm visit-delete-btn" type="button" data-visit-id="${esc(id)}">Delete</button></td>
    </tr>`;
    })
    .join('');

  wireVisitDeleteButtons(tbody);
}

function wireVisitDeleteButtons(tbody) {
  tbody.querySelectorAll('.visit-delete-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.visitId;
      if (!id) return;
      if (
        !(await portal.confirmVisit(
          'Remove visit?',
          'This permanently removes the selected visit submission.',
          'Remove visit',
        ))
      )
        return;

      btn.disabled = true;
      btn.textContent = 'Deleting…';

      try {
        const res = await apiFetch('/api/visits/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!res?.success) throw new Error('Delete failed');

        toast('Visit removed', 'success');
        allVisits = allVisits.filter((v) => (v._id || v.id) !== id);
        el('visits-count').textContent = allVisits.length + ' submissions';
        renderVisitsTable(allVisits);
      } catch (e) {
        console.error('[dashboard] delete visit failed:', e);
        btn.disabled = false;
        btn.textContent = 'Delete';
        toast('Could not delete this submission.', 'danger');
      }
    });
  });
}

function initVisitsClearAll() {
  const clearBtn = el('visits-clear-all');
  if (!clearBtn) return;

  clearBtn.addEventListener('click', async () => {
    if (!allVisits.length) return;
    if (
      !(await portal.confirmVisit(
        'Clear all visits?',
        'This permanently removes every visit submission, including past visits and records hidden by your search.',
        'Delete all visits',
      ))
    )
      return;

    clearBtn.disabled = true;
    clearBtn.textContent = 'Clearing…';

    try {
      const res = await apiFetch('/api/visits', { method: 'DELETE' });
      if (!res?.success) throw new Error('Clear failed');

      allVisits = [];
      toast('Visit submissions cleared', 'success');
      el('visits-count').textContent = '0 submissions';
      renderVisitsTable(allVisits);
    } catch (e) {
      console.error('[dashboard] clear all visits failed:', e);
      toast('Could not clear submissions.', 'danger');
    } finally {
      clearBtn.disabled = false;
      clearBtn.textContent = 'Clear all';
    }
  });
}

/* ══════════════ DISCUSSION DELETE ══════════════ */
function openDeleteModal(id) {
  deleteTargetId = id;
  const disc = allDiscussions.find((d) => d._id === id);
  el('delete-disc-title').textContent = disc ? disc.title : id;
  el('delete-disc-author').textContent = disc ? 'by ' + disc.name : '';
  el('delete-modal').classList.add('open');
}
function closeDeleteModal() {
  deleteTargetId = null;
  el('delete-modal').classList.remove('open');
}
async function confirmDelete() {
  if (!deleteTargetId) return;
  const res = await apiFetch('/api/discussions/' + deleteTargetId, { method: 'DELETE' });
  closeDeleteModal();
  if (res && res.success) {
    toast('Discussion deleted', 'success');
    loadDiscussions();
  } else {
    toast('Delete failed — check server connection', 'danger');
  }
}

/* ══════════════ CONNECT / SETTINGS ══════════════ */
function validApi(value) {
  try {
    const parsed = new URL(value);
    return (
      ['https:', 'http:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}
function connectAndRefresh() {
  const raw = el('api-url-input').value.trim().replace(/\/+$/, '');
  if (raw && !validApi(raw)) return toast('Enter a valid server address.', 'danger');
  el('connection').open = false;
  API_URL = raw;
  localStorage.setItem('sda_admin_api', raw);
  el('settings-api-url').value = raw;
  toast('Connecting' + (raw ? ' to ' + raw : ' (same origin)') + '…');
  location.reload();
}
function saveApiUrl() {
  const raw = el('settings-api-url').value.trim().replace(/\/+$/, '');
  if (raw && !validApi(raw)) return toast('Enter a valid server address.', 'danger');
  el('connection').open = false;
  API_URL = raw;
  localStorage.setItem('sda_admin_api', raw);
  el('api-url-input').value = raw;
  toast('API URL saved', 'success');
  location.reload();
}

/* ══════════════ CHAR COUNTER (announcement text) ══════════════ */
function setupCharCounters() {
  const input = el('ann-text');
  if (!input) return;
  input.addEventListener('input', updateAnnCharCounter);
  updateAnnCharCounter();
}
function updateAnnCharCounter() {
  const input = el('ann-text');
  const counter = el('ann-text-counter');
  if (!input || !counter) return;
  const len = input.value.length;
  counter.textContent = len + ' / ' + input.maxLength + ' characters';
}

/* ══════════════ HELPERS ══════════════ */
function el(id) {
  return document.getElementById(id);
}
function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function toast(msg, type = 'info') {
  const wrap = el('toast-container');
  const t = document.createElement('div');
  t.className = 'toast t-' + type;
  t.textContent = msg;
  wrap.appendChild(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('show')));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 240);
  }, 3200);
}
