'use strict';
// Local visual review only. This process never loads server.js, dotenv, a
// database, or third-party services. No form submissions are accepted.
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const day = 86400000;
const stamp = (days = 0, minutes = 0) => new Date(Date.now() + days * day + minutes * 60000).toISOString();
function samples() {
  const people = [
    {
      _id: 'one',
      name: 'Grace Banda',
      email: 'grace@example.com',
      role: 'superadmin',
      lastAction: 'LOGIN',
      lastSeen: stamp(0, -5),
    },
    {
      _id: 'two',
      name: 'David Mwewa',
      email: 'david@example.com',
      role: 'admin',
      lastAction: 'CREATE_EVENT',
      lastSeen: stamp(0, -25),
    },
    {
      _id: 'three',
      name: 'Anna Phiri',
      email: 'anna@example.com',
      role: 'admin',
      lastAction: 'UPDATE_THEME',
      lastSeen: stamp(-1),
    },
  ];
  const nextSat = (6 - new Date().getUTCDay() + 7) % 7 || 7;
  const events = [
    ['Sabbath worship service', nextSat, '09:00', 'Main sanctuary'],
    ['Community outreach', nextSat + 1, '14:00', 'Makeni Road'],
    ['Midweek prayer meeting', nextSat + 4, '18:00', 'Church hall'],
    ['Youth fellowship', nextSat + 7, '15:30', 'Youth hall'],
  ].map(([title, days, time, location], i) => ({
    _id: 'e' + i,
    title,
    date: stamp(days),
    time,
    location,
    featured: !i,
  }));
  const announcements = [
    ['Choir rehearsal', 'The choir meets in the sanctuary at 16:00 on Friday.', 'Music'],
    ['Food collection', 'Please bring donations of dry goods to the church office.', 'Outreach'],
    ['Bible study', 'The Wednesday group will meet in the church hall.', 'Study'],
  ].map(([title, text, category], i) => ({
    _id: 'a' + i,
    title,
    text,
    category,
    createdAt: stamp(-i),
    reactions: { amen: 5 - i, love: i, praise: 1 },
  }));
  const discussions = [
    ['Chanda M.', 'Finding time for daily devotion', 'Faith', 'How do you make time to study in a busy week?'],
    ['Ruth K.', 'Ideas for our next outreach', 'Service', 'What can we do together for the community?'],
    ['John P.', 'What is your favourite hymn?', 'Music', 'Share a hymn that encouraged you this week.'],
    ['Joy M.', 'Reading the book of John', 'Bible study', 'Which chapter stood out for you?'],
    ['James B.', 'Helping first-time visitors', 'Service', 'How can we help new visitors feel welcome?'],
    ['Peter C.', 'Lessons from the Sabbath School class', 'Faith', 'What did you take away from the lesson?'],
  ].map(([name, title, category, body], i) => ({
    _id: 'd' + i,
    name,
    title,
    category,
    body,
    createdAt: stamp(-i),
    likes: 7 - i,
  }));
  const visits = Array.from({ length: 8 }, (_, i) => ({
    _id: 'v' + i,
    service: i % 2 ? 'Divine service' : 'Sabbath School',
    date: stamp(nextSat + (i > 4 ? 7 : 0)),
    time: i % 2 ? '11:00' : '09:00',
    name: 'Guest ' + (i + 1),
    createdAt: stamp(-i),
  }));
  const donations = [2500, 1000, 750, 1500, 500, 250].map((amount, i) => ({
    amount,
    createdAt: stamp(-i),
    currency: 'ZMW',
  }));
  const audit = [
    [0, 'CREATE_ANNOUNCEMENT', { title: announcements[0].title }],
    [1, 'CREATE_EVENT', { title: events[0].title }],
    [2, 'UPDATE_THEME', { heading: 'Abide in me' }],
    [0, 'UPDATE_FUND_GOAL', { newGoal: 500000 }],
    [1, 'FEATURE_EVENT', { title: events[0].title }],
  ].map(([idx, action, details], i) => ({
    adminId: people[idx]._id,
    adminName: people[idx].name,
    adminEmail: people[idx].email,
    action,
    details,
    ip: '127.0.0.1',
    createdAt: stamp(0, -5 - i * 20),
  }));
  return {
    'auth/me': { ...people[0], id: people[0]._id },
    events,
    visits,
    donations,
    discussions,
    announcements,
    fund: { raised: 342500, goal: 500000, donors: 128 },
    theme: {
      heading: 'Abide in me',
      body: 'This month we reflect on the ways prayer and service bring us closer to Christ and to one another.',
      ref: 'John 15:5',
    },
    gallery: [],
    recaps: [],
    'superadmin/admins': people,
    'superadmin/audit': audit,
    'superadmin/db-stats': {
      admins: people.length,
      announcements: announcements.length,
      discussions: discussions.length,
      donations: donations.length,
      visits: visits.length,
      auditLogs: audit.length,
      themes: 1,
      events: events.length,
      recaps: 0,
      gallery: 0,
    },
  };
}
function createPreview() {
  const app = express();
  const records = samples();
  const pages = ['admin', 'superadmin', 'login', 'signup', 'forgot-password', 'reset-password'];
  const message = 'Preview only. Changes are disabled.';
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; form-action 'none'; connect-src 'self'; frame-ancestors 'none'",
    );
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).json({ error: message });
    next();
  });
  app.use('/api', (req, res) => {
    const key = req.path.slice(1);
    if (!Object.hasOwn(records, key)) return res.sendStatus(404);
    if (key === 'superadmin/audit') {
      const { adminId, action } = req.query;
      const logs = records[key].filter(
        (row) => (!adminId || adminId === row.adminId) && (!action || action === row.action),
      );
      return res.json({ logs, total: logs.length, page: 1, pages: 1 });
    }
    return res.json(records[key]);
  });
  app.get(['/', ...pages.map((p) => '/' + p + '.html')], (req, res) => {
    const file = req.path === '/' ? 'login.html' : req.path.slice(1);
    let html = read(file);
    if (['admin.html', 'superadmin.html'].includes(file)) {
      html = html
        .replace(
          '<div class="workspace">',
          '<div class="workspace"><div class="preview-banner">Read-only preview · Sample data</div>',
        )
        .replace('</body>', '<script src="preview-controls.js"></script></body>');
    } else {
      html = html
        .replace(
          '<form id="auth-form"',
          '<p class="preview-note">Local preview. No credentials needed.</p><form id="auth-form"',
        )
        .replace(
          /<button\s+class="btn btn-primary submit"[\s\S]*?<\/button>/,
          '<a class="btn btn-primary" href="admin.html">Explore the dashboard →</a>',
        )
        .replaceAll(/<input\s+/g, '<input disabled ');
    }
    res.type('html').send(html);
  });
  app.get('/preview-controls.js', (req, res) => {
    res.type('js').send(`document.addEventListener('click',event=>{
      if (event.target.closest('.btn-danger,.actions-cell button,.item-actions button,.card-body .btn-primary,.connection-body .btn,#modal-confirm-btn')){
        event.preventDefault();
        event.stopImmediatePropagation();
        toast('Read-only preview. Changes are disabled.','info');
      }
    },true);`);
  });
  // Use a temporary preview-only session in memory. Do not read or change
  // browser storage and never forward a server address from the login profile.
  app.get(['/admin.js', '/superadmin.js', '/assets/auth.js', '/audit.js'], (req, res) => {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString(
      'base64url',
    );
    const session = req.path === '/assets/auth.js' ? '' : 'preview.' + payload + '.local';
    const script = read(req.path.slice(1)).replaceAll('localStorage.', 'sampleStore.');
    const storage = `'use strict';
    var sampleStore = {
      getItem(key){return key === 'sda_admin_token' ? ${JSON.stringify(session)} : null},
      removeItem(){}, setItem(){}
    };
`;
    res.type('js').send(storage + script);
  });
  for (const dir of ['assets', 'fonts'])
    app.use('/' + dir, express.static(path.join(__dirname, dir), { index: false }));
  return app;
}
module.exports = createPreview;
if (require.main === module) {
  const port = Number(process.env.PREVIEW_PORT || 4175);
  createPreview().listen(port, '127.0.0.1', () =>
    console.log('Local preview at http://127.0.0.1:' + port + '/'),
  );
}
