'use strict';
const portal = (() => {
  const q = (s, root = document) => root.querySelector(s);
  const all = (s, root = document) => [...root.querySelectorAll(s)];
  const byId = (id) => document.getElementById(id);
  const side = byId('sidebar');
  const menu = q('.menu');
  const nav = all('[data-page]');
  const zone = 'Africa/Lusaka';
  const date = (d, options) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...options }).format(d);
  const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(new Date());
  const mark = (name) => `<svg class="icon" aria-hidden="true"><use href="assets/icons.svg#${name}"/></svg>`;
  const activeModal = () => q('.modal-overlay.open,.modal-overlay.show');
  const link = (name) => nav.find((item) => item.dataset.page === name);
  const go = (name) => link(name)?.click();
  const jump = q('.jump');
  const search = byId('jump-input');
  const results = byId('jump-list');
  const connection = byId('connection');
  let lastButton;

  function drawer(show) {
    side.classList.toggle('open', show);
    byId('sidebar-overlay').classList.toggle('open', show);
    menu.setAttribute('aria-expanded', String(show));
    q('.workspace').inert = show;
    if (show) q('.drawer-close').focus();
    else if (side.contains(document.activeElement) && menu.offsetWidth) menu.focus();
  }
  function changed(name) {
    nav.forEach((btn) => {
      if (btn === link(name)) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    const heading = q('.active h1', byId('main'));
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    window.scrollTo(0, 0);
    document.title = link(name).textContent.trim() + ' · Makeni Central SDA';
  }
  const active = q('.nav-item.active');
  active.setAttribute('aria-current', 'page');
  byId('today').textContent = date(new Date(), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const expires = byId('ann-expires');
  if (expires) expires.min = today();
  function identify(user) {
    const hour = Number(date(new Date(), { hour: '2-digit', hourCycle: 'h23' }));
    byId('greeting').textContent =
      (hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening') + ',';
    const full = (user.name || '').trim();
    const parts = full.split(/\s+/);
    byId('first-name').textContent = (parts[0] || 'Admin') + '.';
    byId('account-name').textContent = full || 'Administrator';
    byId('account-email').textContent = user.email || '';
    byId('role-label').textContent = user.role === 'superadmin' ? 'Super admin' : 'Church admin';
    byId('admin-user-avatar').textContent = (
      parts
        .map((p) => p[0])
        .join('')
        .slice(0, 2) || 'A'
    ).toUpperCase();
  }

  function findPages() {
    results.replaceChildren();
    const term = search.value.toLowerCase().trim();
    for (const source of all('.nav-item')) {
      if (source.style.display === 'none' || !source.textContent.toLowerCase().includes(term)) continue;
      const btn = document.createElement('button');
      btn.innerHTML = source.innerHTML;
      btn.onclick = () => {
        jump.close();
        source.click();
      };
      results.append(btn);
    }
    if (!results.children.length) results.innerHTML = '<p>No pages found.</p>';
  }
  function openJump() {
    if (activeModal() || document.querySelector('dialog[open]')) return;
    if (side.classList.contains('open')) drawer(false);
    search.value = '';
    findPages();
    jump.showModal();
    search.focus();
  }
  byId('search-open').onclick = openJump;
  q('button', jump).onclick = () => jump.close();
  search.oninput = findPages;
  jump.addEventListener('click', (e) => {
    if (e.target === jump) jump.close();
  });
  jump.onkeydown = (event) => {
    const current = document.activeElement;
    if (event.key === 'Enter' && current === search) q('button', results)?.click();
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const items = [search, ...all('button', results)];
      const next = items.indexOf(current) + (event.key === 'ArrowDown' ? 1 : -1);
      items[(next + items.length) % items.length].focus();
    }
  };
  document.addEventListener('click', (event) => {
    const action = event.target.closest('[data-go]');
    if (action) go(action.dataset.go);
    if (connection && !connection.contains(event.target)) connection.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openJump();
      return;
    }
    if (jump.open) return;
    const modal = activeModal();
    const trap = modal || (side.classList.contains('open') && side);
    if (e.key === 'Escape') {
      if (modal) q('.modal-close,.modal-actions button', modal)?.click();
      else if (trap) drawer(false);
      else if (connection) connection.open = false;
    }
    if (trap && e.key === 'Tab') {
      const buttons = all('button:not(:disabled),a[href]', trap).filter((n) => n.offsetWidth);
      const first = buttons[0],
        last = buttons.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
      if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  window.matchMedia('(min-width:961px)').addEventListener('change', () => drawer(false));
  for (const modal of all('.modal-overlay')) {
    new MutationObserver(() => {
      if (modal.matches('.open,.show')) {
        lastButton = document.activeElement;
        q('.modal-close,.modal-actions button', modal)?.focus();
      } else lastButton?.focus({ preventScroll: true });
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
  }

  // Keep filters applied when a list is refreshed.
  for (const field of all('[data-filter]')) {
    const list = byId(field.dataset.filter);
    const empty = byId(list.id + '-no-results');
    function filter() {
      const term = field.value.trim().toLocaleLowerCase();
      let found = 0;
      for (const row of list.children) {
        row.hidden = !row.textContent.toLocaleLowerCase().includes(term);
        if (!row.hidden) found++;
      }
      empty.hidden = !term || !!found;
    }
    field.oninput = filter;
    new MutationObserver(filter).observe(list, { childList: true });
  }
  const previews = all('[data-preview]').map((out) => {
    const field = byId(out.dataset.preview),
      initial = out.textContent;
    const update = () => (out.textContent = field.value.trim() || initial);
    field.addEventListener('input', update);
    return update;
  });

  function calendar(events) {
    const box = byId('dash-events');
    box.replaceChildren();
    if (!events.length) {
      box.innerHTML =
        '<div class="empty-state"><p>No events scheduled.</p><button class="text-btn" data-go="events">Add an event</button></div>';
      return;
    }
    for (const ev of [...events].sort((a, b) => new Date(a.date) - new Date(b.date)).slice(0, 3)) {
      const when = new Date(ev.date);
      const line = document.createElement('button');
      line.className = 'event-link';
      line.innerHTML = `<span class="calendar-date"><b>${date(when, { day: '2-digit' })}</b><small>${date(when, { month: 'short' })}</small></span>
        <span class="event-info"><span class="event-name"></span><span class="event-meta"></span></span>${mark('chevron-right')}`;
      q('.event-name', line).textContent = ev.title;
      const meta = q('.event-meta', line);
      if (ev.time || ev.location) meta.innerHTML = mark(ev.time ? 'clock' : 'map-pin');
      meta.append([ev.time, ev.location].filter(Boolean).join('  ·  ') || date(when, { weekday: 'long' }));
      line.onclick = () => {
        go('events');
        const field = q('[data-filter="events-list"]');
        field.value = ev.title;
        field.oninput();
        field.focus();
      };
      box.append(line);
    }
  }
  function unavailable(...ids) {
    ids.forEach((id) => {
      const target = byId(id);
      const msg = '<div class="empty-state">Could not load records. Check the connection and try again.</div>';
      target.innerHTML = target.tagName === 'TBODY' ? '<tr><td colspan="7">' + msg + '</td></tr>' : msg;
    });
  }
  function confirmVisit(title, text, label) {
    const modal = q('.visit-confirm');
    byId('visit-confirm-title').textContent = title;
    byId('visit-confirm-description').textContent = text;
    q('.btn-danger', modal).textContent = label;
    modal.returnValue = 'cancel';
    return new Promise((resolve) => {
      modal.addEventListener('close', () => resolve(modal.returnValue === 'confirm'), { once: true });
      modal.showModal();
    });
  }

  // Reuse the column headings when a table folds into a list on phones.
  for (const table of all('.super table,#page-visits table,#page-donations table')) {
    const labels = all('th', table).map((cell) => cell.textContent.trim());
    const body = q('tbody', table);
    function labelRows() {
      for (const row of body.rows) {
        Array.from(row.cells).forEach((cell, i) => {
          if (cell.colSpan === 1) cell.dataset.label = labels[i];
        });
      }
    }
    table.classList.add('stack');
    new MutationObserver(labelRows).observe(body, { childList: true });
    labelRows();
  }
  return {
    drawer,
    changed,
    identify,
    today,
    go,
    mark,
    calendar,
    unavailable,
    confirmVisit,
    updatePreviews: () => previews.forEach((update) => update()),
  };
})();
function openSidebar() {
  portal.drawer(true);
}
function closeSidebar() {
  portal.drawer(false);
}
