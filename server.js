/**
 * server.js — Makeni Central SDA Church — ADMIN SERVER
 * Node.js + Express + MongoDB (Mongoose) + Cloudinary
 *
 * This server exists to power the admin dashboard only. Public-facing
 * write actions (donations, discussion submissions, visit planner
 * submissions, announcement reactions) are handled by the public site's
 * own server and are NOT duplicated here — this server only reads that
 * shared data back out for the dashboard, plus handles everything an
 * admin does (create/update/delete content, auth, audit log).
 *
 * Image handling mirrors the TXC Motors admin server: uploads are held
 * in memory only (never written to local disk) and pushed straight to
 * Cloudinary, which gives persistent storage across deploys (Render's
 * local filesystem is wiped on every redeploy/restart — local disk
 * storage was silently losing images) plus automatic format handling —
 * including Apple's HEIC/HEIF photos, which Cloudinary decodes and
 * re-encodes to JPG on upload so every image is guaranteed to actually
 * render in a normal browser `<img>` tag, regardless of what format the
 * admin's phone or camera originally captured it in.
 *
 * — Required environment variables —
 *  MONGO_URI                                   MongoDB connection string
 *  JWT_SECRET                                  Long random string (32+ chars) — server refuses to start without it
 *  CLOUDINARY_CLOUD_NAME / _API_KEY / _API_SECRET
 *  INVITE_CODE                                 Code needed to create a new admin account.
 *                                              If it is NOT set, sign-ups are disabled.
 * — Optional —
 *  GMAIL_USER, GMAIL_PASS                      Password-reset emails
 *  ALLOWED_ORIGINS                             Comma-separated extra sites allowed to call the
 *                                              admin API from a browser (public GET routes are
 *                                              always readable cross-origin)
 *  RENDER_EXTERNAL_URL, PORT, NODE_ENV
 *
 * Production dependencies are pinned in package-lock.json. Install with npm ci.
 */

'use strict';

require('dotenv').config();

const express     = require('express');
const mongoose    = require('mongoose');
const cors        = require('cors');
const path        = require('path');
const multer      = require('multer');
const bcrypt      = require('bcryptjs');
const jwt         = require('jsonwebtoken');
const crypto      = require('crypto');
const nodemailer  = require('nodemailer');
const cron        = require('node-cron');
const helmet      = require('helmet');
const rateLimit   = require('express-rate-limit');
const cloudinary  = require('cloudinary').v2;

const app     = express();
const PORT    = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';


/* ═══════════════════════════════════════════════
   ENV CHECKS — fail fast rather than silently
   misbehaving in production.
═══════════════════════════════════════════════ */
if (!process.env.MONGO_URI) {
  console.error('❌ Missing MONGO_URI');
  process.exit(1);
}
if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
  console.error('❌ Missing Cloudinary env vars — set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET');
  process.exit(1);
}

// No fallback secret any more: a hard-coded default would let anyone who
// knows it forge an admin login token.
const JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  console.error('❌ Missing JWT_SECRET — generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
  process.exit(1);
}
if (JWT_SECRET.length < 32) {
  console.warn('⚠️  JWT_SECRET is short — use at least 32 random characters.');
}

// No default invite code any more. If it is not set, nobody can sign up.
const INVITE_CODE = (process.env.INVITE_CODE || '').trim().toUpperCase();
if (!INVITE_CODE) {
  console.warn('⚠️  INVITE_CODE is not set — new admin sign-ups are DISABLED until you set it.');
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

process.on('unhandledRejection', reason => {
  console.error('Unhandled promise rejection:', reason);
});


/* ═══════════════════════════════════════════════
   SMALL HELPERS
═══════════════════════════════════════════════ */
const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const isObjectId = v => typeof v === 'string' && OBJECT_ID_RE.test(v);

// Cleans a string: must be a string, control characters removed,
// HTML tags stripped, trimmed, length-capped. Anything else becomes ''.
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<[a-zA-Z\/!?][^>]*>?/g, '')
    .trim()
    .slice(0, max);
}

// Used on the way OUT for text that visitors wrote (discussions, visits)
// so a malicious submission can't run script inside the admin dashboard.
function stripTagsOut(value) {
  return typeof value === 'string' ? value.replace(/<[a-zA-Z\/!?][^>]*>?/g, '') : value;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toFiniteNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  if (typeof value === 'string' && value.trim() === '') return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const e = value.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : '';
}

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128; // bcrypt only uses the first 72 bytes anyway

// Constant-time comparison for secrets such as the invite code
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Keeps client-supplied audit details small and plain (no nested
// objects of unlimited size, no keys MongoDB would reject).
function safeDetails(input, depth = 0) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || depth > 2) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, val] of Object.entries(input)) {
    if (count >= 20) break;
    const key = String(rawKey).replace(/^\$+/, '').replace(/\./g, '_').slice(0, 40);
    if (!key) continue;
    if (typeof val === 'string')                          out[key] = cleanText(val, 300);
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean' || val === null)    out[key] = val;
    else if (val && typeof val === 'object' && !Array.isArray(val)) out[key] = safeDetails(val, depth + 1);
    count++;
  }
  return out;
}


/* ═══════════════════════════════════════════════
   CLOUDINARY CONFIG
═══════════════════════════════════════════════ */
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Uploads a single in-memory file buffer to Cloudinary.
// `format: 'jpg'` forces Cloudinary to decode whatever it was given —
// JPG, PNG, WEBP, or Apple's HEIC/HEIF — and re-encode it as a JPG on
// their end, so every image stored ends up in a universally-renderable
// format no matter what the admin uploaded it as.
function uploadImageBuffer(buffer, folder) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: 'image', format: 'jpg' },
      (err, result) => {
        if (err) return reject(err);
        resolve(result.secure_url);
      }
    );
    stream.end(buffer);
  });
}

async function uploadImageBuffers(files, folder) {
  const urls = [];
  for (const file of files) {
    try {
      const url = await uploadImageBuffer(file.buffer, folder);
      urls.push(url);
    } catch (err) {
      console.error('⚠️  Image upload failed, skipping:', err.message);
    }
  }
  return urls;
}

// Works out the Cloudinary public_id (e.g. "makeni-central/events/abc123")
// from a stored secure_url. Returns null for anything that is not one of
// OUR images, so this can never be used to delete someone else's assets.
//
// NOTE: the previous version took only the LAST folder name from the URL
// ("events/abc123" instead of "makeni-central/events/abc123"), so
// Cloudinary never found the image and deletes silently did nothing —
// images piled up in your Cloudinary account forever.
function cloudinaryPublicId(imageUrl) {
  if (typeof imageUrl !== 'string') return null;
  const prefix = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload/`;
  if (!imageUrl.startsWith(prefix)) return null;

  let rest = imageUrl.slice(prefix.length).split('?')[0];
  rest = rest.replace(/^v\d+\//, '');       // strip version segment
  rest = rest.replace(/\.[a-z0-9]+$/i, ''); // strip file extension
  try { rest = decodeURIComponent(rest); } catch (e) { return null; }

  return rest.startsWith('makeni-central/') ? rest : null;
}

// Best-effort Cloudinary delete — never throws. Anything that isn't
// one of our Cloudinary images (e.g. old local /uploads/... paths left
// over from before the migration) is ignored.
async function deleteCloudinaryImage(imageUrl) {
  try {
    const publicId = cloudinaryPublicId(imageUrl);
    if (!publicId) return;
    await cloudinary.uploader.destroy(publicId);
  } catch (err) {
    console.warn('⚠️  Cloudinary delete failed:', err.message);
  }
}


/* ═══════════════════════════════════════════════
   UPLOADS — multer stays in charge of parsing the
   multipart/form-data request, but now uses memory
   storage: files land in req.file.buffer / req.files[].buffer
   and go straight to Cloudinary, never touching local disk.
═══════════════════════════════════════════════ */
const memoryStorage = multer.memoryStorage();

// Accepts standard web formats plus Apple's HEIC/HEIF. iOS Safari and
// the Photos app usually report HEIC files with one of the mimetypes
// below, but mimetype sniffing for HEIC is notoriously inconsistent
// across browsers/OSes — some report 'application/octet-stream' — so
// we also fall back to checking the file extension. The real file
// contents are then checked again (see verifyUploadedImages) because
// both of those are supplied by the browser and can be faked.
const IMAGE_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp',
  'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
];
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
const IMAGE_FILTER_ERROR  = 'Only JPG, PNG, WEBP, and HEIC/HEIF (iPhone) images are allowed';
const IMAGE_CONTENT_ERROR = 'One or more files are not real JPG, PNG, WEBP, or HEIC/HEIF images';

function imageFileFilter(req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mimeOk = IMAGE_MIME_TYPES.includes(file.mimetype);
  const extOk  = IMAGE_EXTENSIONS.includes(ext);
  if (!mimeOk && !extOk) {
    const err = new Error(IMAGE_FILTER_ERROR);
    err.code = 'INVALID_FILE_TYPE';
    return cb(err);
  }
  cb(null, true);
}

// Looks at the first bytes of the file to confirm it really is an image.
const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'];
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
      HEIC_BRANDS.includes(buf.subarray(8, 12).toString('ascii').toLowerCase())) return 'heic';
  return null;
}

// Runs right after multer. Files only exist in memory, so rejecting is
// as simple as answering with an error.
function verifyUploadedImages(req, res, next) {
  const files = req.files || (req.file ? [req.file] : []);
  if (files.some(f => !detectImageType(f.buffer))) {
    return res.status(400).json({ error: IMAGE_CONTENT_ERROR });
  }
  next();
}

const uploadEventPoster = multer({
  storage: memoryStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 5MB
});

const uploadRecapImages = multer({
  storage: memoryStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 5 * 1024 * 1024, files: 10 }, // 5MB each, 10 max
});

const uploadGalleryPhoto = multer({
  storage: memoryStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 5MB
});


/* ═══════════════════════════════════════════════
   SECURITY MIDDLEWARE
═══════════════════════════════════════════════ */

// Render sits behind a reverse proxy — needed so rate limiting and the
// audit log see the visitor's real IP instead of the proxy's.
app.set('trust proxy', 1);

// Security headers (HSTS, nosniff, clickjacking protection, no X-Powered-By…).
// CSP is OFF for now because the dashboard pages likely use inline
// scripts/styles; turning it on blind would break them.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// CORS — the dashboard is served by this same server, so it needs no CORS.
// Only origins in ALLOWED_ORIGINS (plus localhost outside production) may
// call the admin API from another site. The public READ routes (GET
// fund / discussions / announcements / events / recaps / gallery / theme)
// stay open to every site via `publicCors` below, because the public
// website displays this data.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    if (!IS_PROD && LOCAL_ORIGIN.test(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
const publicCors = cors();

app.use(express.json({ limit: '50kb' }));

// ── Rate limiting ──
const rlBase = { standardHeaders: true, legacyHeaders: false };
const rlMessage = text => ({ error: text });

const apiLimiter = rateLimit({
  ...rlBase, windowMs: 15 * 60 * 1000, limit: 1500,
  message: rlMessage('Too many requests — please slow down.'),
});
const loginLimiter = rateLimit({
  ...rlBase, windowMs: 15 * 60 * 1000, limit: 10,
  message: rlMessage('Too many login attempts — try again in 15 minutes.'),
});
const signupLimiter = rateLimit({
  ...rlBase, windowMs: 60 * 60 * 1000, limit: 10,
  message: rlMessage('Too many sign-up attempts — try again later.'),
});
const resetLimiter = rateLimit({
  ...rlBase, windowMs: 60 * 60 * 1000, limit: 6,
  message: rlMessage('Too many password-reset requests — try again later.'),
});
app.use('/api', apiLimiter);

// Every :id must be a real 24-char ObjectId (also stops malformed ids
// from causing 500 CastErrors).
app.param('id', (req, res, next, id) => {
  if (!isObjectId(id)) return res.status(400).json({ error: 'Invalid id' });
  next();
});


/* ═══════════════════════════════════════════════
   STATIC FILES
   The old version served the WHOLE project folder, which exposed
   server.js (including the old fallback JWT secret and invite code),
   package.json and anything else sitting next to it. Now only normal
   website file types are served, and server-side files are blocked
   by name. For best safety, move your HTML/CSS/JS/images into a
   `public/` folder and serve only that.
═══════════════════════════════════════════════ */
const STATIC_ALLOWED_EXT = new Set([
  '.html', '.htm', '.css', '.js',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.otf',
  '.txt', '.xml', '.webmanifest',
]);
const STATIC_BLOCKED_NAMES = new Set([
  'server.js', 'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
  'render.yaml', 'dockerfile', 'procfile',
]);

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();

  let decoded;
  try { decoded = decodeURIComponent(req.path).toLowerCase(); }
  catch (e) { return res.status(400).end(); }

  if (decoded === '/' || decoded.startsWith('/api/')) return next();

  const parts = decoded.split('/').filter(Boolean);
  if (parts.some(seg => seg.startsWith('.') || seg === 'node_modules')) return res.status(404).end();

  const base = parts[parts.length - 1] || '';
  if (STATIC_BLOCKED_NAMES.has(base)) return res.status(404).end();

  const ext = path.extname(base);
  if (ext && !STATIC_ALLOWED_EXT.has(ext)) return res.status(404).end();

  next();
});

app.use(express.static(path.join(__dirname), { dotfiles: 'ignore' }));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'login.html'));
});


/* ═══════════════════════════════════════════════
   MONGODB CONNECTION
   FIX: added serverSelectionTimeoutMS/socketTimeoutMS so a cold or
   dropped connection fails fast with a clear error instead of hanging
   the request until it times out — plus connection-state logging so
   Render logs actually show when/why a disconnect happened.
═══════════════════════════════════════════════ */
mongoose.connect(process.env.MONGO_URI, {
  serverSelectionTimeoutMS: 10000, // fail fast instead of hanging ~30s
  socketTimeoutMS: 45000,
})
  .then(() => console.log('✦ MongoDB connected'))
  .catch(err => { console.error('MongoDB connection error:', err); process.exit(1); });

mongoose.connection.on('disconnected', () => console.warn('⚠️  MongoDB disconnected'));
mongoose.connection.on('reconnected', () => console.log('✅ MongoDB reconnected'));
mongoose.connection.on('error', err => console.error('⚠️  MongoDB connection error:', err.message));


/* ═══════════════════════════════════════════════
   AUTH — User Model & Middleware
═══════════════════════════════════════════════ */

const userSchema = new mongoose.Schema({
  name:       { type: String, required: true, maxlength: 100 },
  email:      { type: String, required: true, unique: true, lowercase: true },
  password:   { type: String, required: true },
  role:       { type: String, default: 'admin', enum: ['admin', 'superadmin'] },
  blocked:    { type: Boolean, default: false },
  lastSeen:   { type: Date,   default: null },
  lastAction: { type: String, default: null },
  // Set whenever the password is reset. Login tokens issued BEFORE this
  // moment stop working, so resetting a password also logs out anyone
  // who was using the old one.
  passwordChangedAt: { type: Date, default: null },
  createdAt:  { type: Date,   default: Date.now },
});
const User = mongoose.model('User', userSchema);

const passwordResetSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  token:     { type: String, required: true },
  // TTL index: MongoDB deletes expired reset records automatically
  expiresAt: { type: Date,   required: true, index: { expires: 0 } },
  used:      { type: Boolean, default: false },
});
const PasswordReset = mongoose.model('PasswordReset', passwordResetSchema);

// Nodemailer transporter (Gmail SMTP)
// Requires GMAIL_USER and GMAIL_PASS (16-char App Password) in .env
const mailer = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_PASS,
  },
});

// A real bcrypt hash used only to keep login timing the same whether or
// not the email exists (stops attackers discovering which emails are admins).
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 12);

// ONE function checks every protected request against the database:
// valid signature, account still exists, not blocked, role is the
// CURRENT role (not whatever was in the token), password not changed
// since the token was issued, and (optionally) super admin.
async function authenticate(req, res, next, { superOnly = false, touch = false } = {}) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Unauthorized — please sign in' });

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (e) {
    return res.status(401).json({ error: 'Session expired — please sign in again' });
  }
  if (!decoded || !isObjectId(String(decoded.id))) {
    return res.status(401).json({ error: 'Session expired — please sign in again' });
  }

  try {
    const user = await User.findById(decoded.id)
      .select('blocked role name email passwordChangedAt').lean();

    if (!user)        return res.status(401).json({ error: 'Account not found' });
    if (user.blocked) return res.status(403).json({ error: 'Your account has been suspended' });
    if (user.passwordChangedAt && (decoded.iat || 0) * 1000 < user.passwordChangedAt.getTime()) {
      return res.status(401).json({ error: 'Session expired — please sign in again' });
    }
    if (superOnly && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Super admin access required' });
    }

    req.user = { id: String(user._id), email: user.email, name: user.name, role: user.role };

    if (touch) {
      const action = `${req.method} ${req.route && req.route.path ? req.route.path : req.path}`;
      User.findByIdAndUpdate(user._id, { lastSeen: new Date(), lastAction: action }).catch(() => {});
    }
    next();
  } catch (err) {
    console.error('authenticate():', err);
    res.status(500).json({ error: 'Server error' });
  }
}

const requireAuthStrict = (req, res, next) => authenticate(req, res, next, { touch: true });
const requireSuperAdmin = (req, res, next) => authenticate(req, res, next, { superOnly: true });


/* ═══════════════════════════════════════════════
   AUTH ROUTES
═══════════════════════════════════════════════ */

// POST /api/auth/signup
app.post('/api/auth/signup', signupLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const name  = cleanText(b.name, 100);
    const email = normalizeEmail(b.email);
    const password   = typeof b.password === 'string' ? b.password : '';
    const inviteCode = typeof b.inviteCode === 'string' ? b.inviteCode : '';

    if (!INVITE_CODE) {
      return res.status(403).json({ error: 'Sign-ups are currently disabled' });
    }
    if (!name || !email || !password || !inviteCode) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    if (!safeEqual(inviteCode.trim().toUpperCase(), INVITE_CODE)) {
      return res.status(403).json({ error: 'Invalid invite code' });
    }
    if (password.length < PASSWORD_MIN) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    if (password.length > PASSWORD_MAX) {
      return res.status(400).json({ error: 'Password is too long' });
    }
    const exists = await User.findOne({ email });
    if (exists) return res.status(409).json({ error: 'An account with this email already exists' });

    const hash = await bcrypt.hash(password, 12);
    const userCount = await User.countDocuments();
    const role = userCount === 0 ? 'superadmin' : 'admin';
    await User.create({ name, email, password: hash, role });
    res.status(201).json({ success: true });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    console.error('POST /api/auth/signup:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/auth/login
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

    const user = email.length <= 254 ? await User.findOne({ email }) : null;

    // Always run bcrypt (against a dummy hash if no such user) so the
    // response time doesn't reveal whether the email is registered.
    const match = password.length <= PASSWORD_MAX
      ? await bcrypt.compare(password, user ? user.password : DUMMY_HASH)
      : false;

    if (!user || !match) return res.status(401).json({ error: 'Invalid email or password' });
    if (user.blocked)    return res.status(403).json({ error: 'Your account has been suspended' });

    const token = jwt.sign(
      { id: user._id, email: user.email, name: user.name, role: user.role },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '8h' }
    );

    User.findByIdAndUpdate(user._id, { lastSeen: new Date(), lastAction: 'LOGIN' }).catch(() => {});

    res.json({ token, name: user.name, email: user.email, role: user.role });
  } catch (err) {
    console.error('POST /api/auth/login:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/auth/me
app.get('/api/auth/me', requireAuthStrict, (req, res) => {
  res.json({ id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role });
});

// Builds the reset token + emails the link. Runs AFTER the response has
// been sent, so the reply takes the same time whether or not the email
// belongs to an admin (no account-guessing by timing).
async function sendPasswordResetEmail(email) {
  const user = await User.findOne({ email });
  if (!user) return;

  // Invalidate any existing unused tokens for this user
  await PasswordReset.deleteMany({ userId: user._id });

  const rawToken    = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

  await PasswordReset.create({
    userId:    user._id,
    token:     hashedToken,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
  });

  const BASE_URL = (process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
  const resetUrl = `${BASE_URL}/reset-password.html?token=${rawToken}`;

  await mailer.sendMail({
    from:    `"Makeni Central SDA Admin" <${process.env.GMAIL_USER}>`,
    to:      user.email,
    subject: 'Reset your admin password',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px 24px;background:#fff;border-radius:12px;border:1px solid #e2e2e2">
        <div style="text-align:center;margin-bottom:24px">
          <div style="width:48px;height:48px;border-radius:50%;background:#041534;display:inline-flex;align-items:center;justify-content:center;font-family:Georgia,serif;font-size:20px;color:#e6c364;font-weight:700">M</div>
          <h2 style="margin:12px 0 4px;color:#041534;font-size:18px">Makeni Central SDA</h2>
          <p style="color:#777;font-size:12px;letter-spacing:.08em;text-transform:uppercase;margin:0">Admin Portal</p>
        </div>
        <p style="color:#1a1c1c;font-size:15px">Hi <strong>${escapeHtml(user.name)}</strong>,</p>
        <p style="color:#45464e;font-size:14px;line-height:1.6">
          We received a request to reset your password. Click the button below to choose a new one.
          This link will expire in <strong>1 hour</strong>.
        </p>
        <div style="text-align:center;margin:28px 0">
          <a href="${resetUrl}" style="background:#041534;color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-size:14px;font-weight:600;display:inline-block">
            Reset Password
          </a>
        </div>
        <p style="color:#888;font-size:12px;line-height:1.6">
          If you didn't request this, you can safely ignore this email — your password will remain unchanged.
        </p>
        <hr style="border:none;border-top:1px solid #eee;margin:24px 0"/>
        <p style="color:#aaa;font-size:11px;text-align:center">Makeni Central SDA Church Admin Portal</p>
      </div>
    `,
  });
}

// POST /api/auth/forgot-password
app.post('/api/auth/forgot-password', resetLimiter, (req, res) => {
  const raw = (req.body || {}).email;
  if (typeof raw !== 'string' || !raw.trim()) {
    return res.status(400).json({ error: 'Email is required' });
  }

  // Always respond 200 straight away — don't reveal whether the email exists
  res.json({ success: true });

  const email = normalizeEmail(raw);
  if (!email) return;
  sendPasswordResetEmail(email).catch(err => {
    console.error('POST /api/auth/forgot-password (background):', err.message);
  });
});

// POST /api/auth/reset-password
app.post('/api/auth/reset-password', resetLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const token = typeof b.token === 'string' ? b.token.trim() : '';
    const password = typeof b.password === 'string' ? b.password : '';

    if (!token || !password) return res.status(400).json({ error: 'Token and password are required' });
    if (password.length < PASSWORD_MIN) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (password.length > PASSWORD_MAX) return res.status(400).json({ error: 'Password is too long' });
    if (!/^[a-f\d]{64}$/i.test(token)) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired' });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    // Claim the token atomically so two requests can't both use it
    const resetRecord = await PasswordReset.findOneAndUpdate(
      { token: hashedToken, used: false, expiresAt: { $gt: new Date() } },
      { $set: { used: true } }
    );

    if (!resetRecord) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired' });
    }

    const hash = await bcrypt.hash(password, 12);
    await User.findByIdAndUpdate(resetRecord.userId, {
      password: hash,
      passwordChangedAt: new Date(),
    });
    await PasswordReset.deleteMany({ userId: resetRecord.userId });

    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/auth/reset-password:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


/* ═══════════════════════════════════════════════
   SCHEMAS & MODELS
═══════════════════════════════════════════════ */

const donationSchema = new mongoose.Schema({
  amount:    { type: Number, required: true, min: 1 },
  currency:  { type: String, default: 'ZMW' },
  createdAt: { type: Date,   default: Date.now },
});
const Donation = mongoose.model('Donation', donationSchema);

const fundSchema = new mongoose.Schema({
  raised:  { type: Number, default: 0 },
  goal:    { type: Number, default: 500000 },
  donors:  { type: Number, default: 0 },
});
const Fund = mongoose.model('Fund', fundSchema);

const discussionSchema = new mongoose.Schema({
  name:      { type: String, required: true, maxlength: 100 },
  category:  { type: String, required: true, maxlength: 60  },
  title:     { type: String, required: true, maxlength: 100 },
  body:      { type: String, required: true, maxlength: 1000 },
  likes:     { type: Number, default: 0 },
  comments:  { type: Number, default: 0 },
  createdAt: { type: Date,   default: Date.now },
});
const Discussion = mongoose.model('Discussion', discussionSchema);

const themeSchema = new mongoose.Schema({
  heading:   { type: String, required: true, maxlength: 60 },
  ref:       { type: String, default: '',    maxlength: 40 },
  body:      { type: String, default: '',    maxlength: 300 },
  updatedAt: { type: Date,   default: Date.now },
});
const Theme = mongoose.model('Theme', themeSchema);

// ── Announcement ──
const ANNOUNCEMENT_REACTION_KEYS = ['amen', 'love', 'praise'];

const announcementSchema = new mongoose.Schema({
  text:      { type: String, required: true, maxlength: 1500 },
  title:     { type: String, default: '',        maxlength: 100 },
  category:  { type: String, default: 'general', maxlength: 40, lowercase: true, trim: true },
  expiresAt: { type: Date,   default: null },
  reactions: {
    amen:   { type: Number, default: 0, min: 0 },
    love:   { type: Number, default: 0, min: 0 },
    praise: { type: Number, default: 0, min: 0 },
  },
  createdAt: { type: Date,   default: Date.now },
});
const Announcement = mongoose.model('Announcement', announcementSchema);

// ── Visit — "Plan Your Visit" modal submissions ──
const visitSchema = new mongoose.Schema({
  date:      { type: Date,   required: true },
  service:   { type: String, required: true, maxlength: 60  },
  time:      { type: String, default: '',    maxlength: 60  },
  name:      { type: String, default: '',    maxlength: 100 },
  phone:     { type: String, default: '',    maxlength: 20  },
  createdAt: { type: Date,   default: Date.now },
});
const Visit = mongoose.model('Visit', visitSchema);

// ── Event — Upcoming Events + Featured Event on news.html ──
// posterUrl now stores a full Cloudinary secure_url (or '' if none),
// not a local /uploads/... path.
const eventSchema = new mongoose.Schema({
  title:     { type: String,  required: true, maxlength: 120 },
  posterUrl: { type: String,  default: '' },
  date:      { type: Date,    required: true },
  time:      { type: String,  default: '',    maxlength: 60  },
  location:  { type: String,  default: '',    maxlength: 150 },
  info:      { type: String,  default: '',    maxlength: 1000 },
  featured:  { type: Boolean, default: false },
  createdAt: { type: Date,    default: Date.now },
});
const Event = mongoose.model('Event', eventSchema);

// ── Recap — Event Recaps gallery on news.html ──
// images now stores full Cloudinary secure_urls.
const recapSchema = new mongoose.Schema({
  title:       { type: String, required: true, maxlength: 120 },
  description: { type: String, default: '',    maxlength: 1000 },
  images: {
    type: [String],
    default: [],
    validate: {
      validator: arr => arr.length > 0 && arr.length <= 10,
      message: 'A recap needs between 1 and 10 images',
    },
  },
  createdAt: { type: Date, default: Date.now },
});
const Recap = mongoose.model('Recap', recapSchema);

// ── GalleryPhoto — home page "Moments of Grace" gallery ──
// One document per photo (not grouped into albums like Recap) so each
// tile on the home page can be filtered independently by category.
// imageUrl stores a full Cloudinary secure_url, same as events/recaps.
const GALLERY_CATEGORIES = ['worship', 'youth', 'community', 'baptism', 'events'];

const galleryPhotoSchema = new mongoose.Schema({
  title:     { type: String, required: true, maxlength: 120 },
  category:  { type: String, required: true, enum: GALLERY_CATEGORIES },
  imageUrl:  { type: String, required: true }, // Cloudinary secure_url
  createdAt: { type: Date,   default: Date.now },
});
const GalleryPhoto = mongoose.model('GalleryPhoto', galleryPhotoSchema);


/* ═══════════════════════════════════════════════
   ROUTES — READS used by the admin dashboard
   (also doubles as the data the public site displays,
   but all public WRITES live on the other server)
═══════════════════════════════════════════════ */

app.get('/api/fund', publicCors, async (req, res) => {
  try {
    let fund = await Fund.findOne();
    if (!fund) fund = await Fund.create({ raised: 0, goal: 500000, donors: 0 });
    res.json({ raised: fund.raised, goal: fund.goal, donors: fund.donors });
  } catch (err) {
    console.error('GET /api/fund:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/discussions', publicCors, async (req, res) => {
  try {
    // Only a plain string is accepted — blocks ?category[$ne]=x injection
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const filter = category && category !== 'all' ? { category } : {};
    const discussions = await Discussion.find(filter).sort({ createdAt: -1 }).limit(500).lean();

    // Visitor-written text: strip any HTML before it reaches a page
    res.json(discussions.map(d => ({
      ...d,
      name:     stripTagsOut(d.name),
      category: stripTagsOut(d.category),
      title:    stripTagsOut(d.title),
      body:     stripTagsOut(d.body),
    })));
  } catch (err) {
    console.error('GET /api/discussions:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/theme', publicCors, async (req, res) => {
  try {
    const theme = await Theme.findOne().sort({ updatedAt: -1 }).lean();
    res.json(theme || null);
  } catch (err) {
    console.error('GET /api/theme:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/announcements', publicCors, async (req, res) => {
  try {
    const now = new Date();
    const announcements = await Announcement
      .find({ $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] })
      .sort({ createdAt: -1 }).limit(300).lean();
    res.json(announcements);
  } catch (err) {
    console.error('GET /api/announcements:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/events', publicCors, async (req, res) => {
  try {
    const now = new Date();
    const events = await Event.find({ date: { $gte: now } }).sort({ date: 1 }).limit(300).lean();
    res.json(events);
  } catch (err) {
    console.error('GET /api/events:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/recaps', publicCors, async (req, res) => {
  try {
    const recaps = await Recap.find().sort({ createdAt: -1 }).limit(300).lean();
    res.json(recaps);
  } catch (err) {
    console.error('GET /api/recaps:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /api/gallery ──
// Home page "Moments of Grace" gallery photos, newest first.
// Optional ?category=worship|youth|community|baptism|events filters;
// omit (or pass "all") to get everything. Read-only here — writes are
// below in the ROUTES — ADMIN section, gated by requireAuthStrict.
app.get('/api/gallery', publicCors, async (req, res) => {
  try {
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const filter = category && category !== 'all' ? { category } : {};
    const photos = await GalleryPhoto.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json(photos);
  } catch (err) {
    console.error('GET /api/gallery:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


/* ═══════════════════════════════════════════════
   AUDIT LOG — Schema & helper
═══════════════════════════════════════════════ */

const auditSchema = new mongoose.Schema({
  adminId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  adminName:  { type: String, required: true },
  adminEmail: { type: String, required: true },
  action:     { type: String, required: true, maxlength: 80 },
  details:    { type: mongoose.Schema.Types.Mixed, default: {} },
  ip:         { type: String, default: '' },
  createdAt:  { type: Date,   default: Date.now },
});
const AuditLog = mongoose.model('AuditLog', auditSchema);

async function audit(req, action, details = {}) {
  try {
    // req.ip respects `trust proxy`, so it can't be faked by sending
    // your own X-Forwarded-For header like the old code allowed.
    await AuditLog.create({
      adminId:    req.user.id,
      adminName:  req.user.name,
      adminEmail: req.user.email,
      action, details,
      ip: req.ip || 'unknown',
    });
  } catch (e) {
    console.warn('audit() failed:', e.message);
  }
}


/* ═══════════════════════════════════════════════
   ROUTES — ADMIN
   EVERY route below checks the login on its own
   (requireAuthStrict). The old version relied on a
   path-prefix guard for several of them, which is easy
   to break by accident when adding a new route.
═══════════════════════════════════════════════ */

app.post('/api/audit', requireAuthStrict, async (req, res) => {
  try {
    const b = req.body || {};
    const action = cleanText(b.action, 80).toUpperCase();
    if (!action) return res.status(400).json({ error: 'action required' });
    await audit(req, action, safeDetails(b.details));
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/audit:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/donations', requireAuthStrict, async (req, res) => {
  try {
    const donations = await Donation.find().sort({ createdAt: -1 }).limit(5000).lean();
    res.json(donations);
  } catch (err) {
    console.error('GET /api/donations:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/visits', requireAuthStrict, async (req, res) => {
  try {
    const { upcoming } = req.query;
    const filter = upcoming === 'true'
      ? { date: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) } }
      : {};

    const visits = await Visit.find(filter).sort({ date: 1 }).limit(5000).lean();

    // Visitor-written text: strip any HTML before it reaches the dashboard
    res.json(visits.map(v => ({
      ...v,
      service: stripTagsOut(v.service),
      time:    stripTagsOut(v.time),
      name:    stripTagsOut(v.name),
      phone:   stripTagsOut(v.phone),
    })));
  } catch (err) {
    console.error('GET /api/visits:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/discussions/:id', requireAuthStrict, async (req, res) => {
  try {
    const discussion = await Discussion.findByIdAndDelete(req.params.id);
    if (!discussion) return res.status(404).json({ error: 'Not found' });
    await audit(req, 'DELETE_DISCUSSION', { discussionId: discussion._id, title: discussion.title });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/discussions/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/fund/goal', requireAuthStrict, async (req, res) => {
  try {
    const goal = toFiniteNumber((req.body || {}).goal);
    if (!Number.isFinite(goal) || goal <= 0 || goal > 1e9) {
      return res.status(400).json({ error: 'Invalid goal amount' });
    }
    const fund = await Fund.findOneAndUpdate({}, { $set: { goal } }, { upsert: true, new: true });
    await audit(req, 'UPDATE_FUND_GOAL', { newGoal: fund.goal });
    res.json({ success: true, goal: fund.goal });
  } catch (err) {
    console.error('POST /api/fund/goal:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/theme', requireAuthStrict, async (req, res) => {
  try {
    const b = req.body || {};
    const heading = cleanText(b.heading, 60);
    if (!heading) return res.status(400).json({ error: 'Heading required' });
    await Theme.deleteMany({});
    const theme = await Theme.create({
      heading,
      ref:  cleanText(b.ref, 40),
      body: cleanText(b.body, 300),
    });
    await audit(req, 'UPDATE_THEME', { heading: theme.heading });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/theme:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/announcements', requireAuthStrict, async (req, res) => {
  try {
    const b = req.body || {};
    const text = cleanText(b.text, 1500);
    if (!text) return res.status(400).json({ error: 'Text required' });

    let expiresAt = null;
    if (b.expiresAt) {
      expiresAt = typeof b.expiresAt === 'string' ? new Date(b.expiresAt) : null;
      if (!expiresAt || isNaN(expiresAt.getTime())) {
        return res.status(400).json({ error: 'Invalid expiry date' });
      }
    }

    const ann = await Announcement.create({
      text,
      title:    cleanText(b.title, 100),
      category: cleanText(b.category, 40).toLowerCase() || 'general',
      expiresAt,
    });
    await audit(req, 'CREATE_ANNOUNCEMENT', { announcementId: ann._id, title: ann.title });
    res.status(201).json({ success: true, id: ann._id });
  } catch (err) {
    console.error('POST /api/announcements:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/announcements/:id', requireAuthStrict, async (req, res) => {
  try {
    const ann = await Announcement.findByIdAndDelete(req.params.id);
    if (!ann) return res.status(404).json({ error: 'Not found' });
    await audit(req, 'DELETE_ANNOUNCEMENT', { announcementId: ann._id, title: ann.title });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/announcements/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── DELETE /api/visits/:id ──
// Removes a single visit submission. Requires auth and is logged.
app.delete('/api/visits/:id', requireAuthStrict, async (req, res) => {
  try {
    const deleted = await Visit.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Visit not found' });
    }
    await audit(req, 'DELETE_VISIT', { visitId: deleted._id, name: deleted.name });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/visits/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── DELETE /api/visits ──
// Clears ALL visit submissions. Requires auth and is logged.
app.delete('/api/visits', requireAuthStrict, async (req, res) => {
  try {
    const result = await Visit.deleteMany({});
    await audit(req, 'CLEAR_VISITS', { deleted: result.deletedCount });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/visits:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/events — multipart/form-data: fields + a single `poster` file.
// The login is checked BEFORE multer so strangers can't push files
// through to Cloudinary. The file is parsed into memory by multer, then
// streamed straight to Cloudinary — nothing is ever written to local disk.
app.post('/api/events', requireAuthStrict, uploadEventPoster.single('poster'), verifyUploadedImages, async (req, res) => {
  try {
    const b = req.body || {};
    const title = cleanText(b.title, 120);

    if (!title || !b.date || typeof b.date !== 'string') {
      return res.status(400).json({ error: 'Title and date are required' });
    }

    const parsedDate = new Date(b.date);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date' });
    }

    let posterUrl = '';
    if (req.file) {
      console.log('⬆️  Uploading event poster to Cloudinary...');
      posterUrl = await uploadImageBuffer(req.file.buffer, 'makeni-central/events');
      console.log('✅ Poster uploaded');
    }

    const event = await Event.create({
      title,
      posterUrl,
      date:      parsedDate,
      time:      cleanText(b.time, 60),
      location:  cleanText(b.location, 150),
      info:      cleanText(b.info, 1000),
    });

    await audit(req, 'CREATE_EVENT', { eventId: event._id, title: event.title });
    res.status(201).json({ success: true, id: event._id });
  } catch (err) {
    console.error('POST /api/events:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.patch('/api/events/:id/feature', requireAuthStrict, async (req, res) => {
  try {
    const exists = await Event.exists({ _id: req.params.id });
    if (!exists) return res.status(404).json({ error: 'Not found' });

    await Event.updateMany({}, { $set: { featured: false } });
    await Event.findByIdAndUpdate(req.params.id, { $set: { featured: true } });

    await audit(req, 'FEATURE_EVENT', { eventId: req.params.id });
    res.json({ success: true });
  } catch (err) {
    console.error('PATCH /api/events/:id/feature:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/events/:id', requireAuthStrict, async (req, res) => {
  try {
    const event = await Event.findByIdAndDelete(req.params.id);
    if (!event) return res.status(404).json({ error: 'Not found' });

    await deleteCloudinaryImage(event.posterUrl);
    await audit(req, 'DELETE_EVENT', { eventId: event._id, title: event.title });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/events/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/recaps — multipart/form-data: fields + up to 10 files under `images`
app.post('/api/recaps', requireAuthStrict, uploadRecapImages.array('images', 10), verifyUploadedImages, async (req, res) => {
  try {
    const b = req.body || {};
    const title = cleanText(b.title, 120);

    if (!title) {
      return res.status(400).json({ error: 'Title is required' });
    }
    if (!req.files || !req.files.length) {
      return res.status(400).json({ error: 'At least one image is required' });
    }

    console.log(`⬆️  Uploading ${req.files.length} recap image(s) to Cloudinary...`);
    const images = await uploadImageBuffers(req.files, 'makeni-central/recaps');
    console.log(`✅ Uploaded ${images.length} image(s)`);

    if (!images.length) {
      return res.status(500).json({ error: 'All image uploads failed — please try again' });
    }

    const recap = await Recap.create({
      title,
      description: cleanText(b.description, 1000),
      images,
    });

    await audit(req, 'CREATE_RECAP', { recapId: recap._id, title: recap.title, images: images.length });
    res.status(201).json({ success: true, id: recap._id });
  } catch (err) {
    console.error('POST /api/recaps:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/recaps/:id', requireAuthStrict, async (req, res) => {
  try {
    const recap = await Recap.findByIdAndDelete(req.params.id);
    if (!recap) return res.status(404).json({ error: 'Not found' });

    for (const imgUrl of (recap.images || [])) {
      await deleteCloudinaryImage(imgUrl);
    }
    await audit(req, 'DELETE_RECAP', { recapId: recap._id, title: recap.title });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/recaps/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/gallery — multipart/form-data: `title` + `category` fields
// + a single `photo` file. Category must be one of GALLERY_CATEGORIES
// so it always lines up with a filter pill on the home page. Image is
// parsed into memory by multer, then streamed straight to Cloudinary.
app.post('/api/gallery', requireAuthStrict, uploadGalleryPhoto.single('photo'), verifyUploadedImages, async (req, res) => {
  try {
    const b = req.body || {};
    const title = cleanText(b.title, 120);
    const category = typeof b.category === 'string' ? b.category : '';

    if (!title || !category) {
      return res.status(400).json({ error: 'Title and category are required' });
    }
    if (!GALLERY_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Invalid category' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'A photo is required' });
    }

    console.log('⬆️  Uploading gallery photo to Cloudinary...');
    const imageUrl = await uploadImageBuffer(req.file.buffer, 'makeni-central/gallery');
    console.log('✅ Gallery photo uploaded');

    const photo = await GalleryPhoto.create({ title, category, imageUrl });

    await audit(req, 'CREATE_GALLERY_PHOTO', { photoId: photo._id, title: photo.title, category: photo.category });
    res.status(201).json({ success: true, id: photo._id });
  } catch (err) {
    console.error('POST /api/gallery:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/gallery/:id
app.delete('/api/gallery/:id', requireAuthStrict, async (req, res) => {
  try {
    const photo = await GalleryPhoto.findByIdAndDelete(req.params.id);
    if (!photo) return res.status(404).json({ error: 'Not found' });

    await deleteCloudinaryImage(photo.imageUrl);
    await audit(req, 'DELETE_GALLERY_PHOTO', { photoId: photo._id, title: photo.title });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/gallery/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


/* ═══════════════════════════════════════════════
   ROUTES — SUPER ADMIN
   (requireSuperAdmin is defined with the other auth
   middleware above)
═══════════════════════════════════════════════ */

app.get('/api/superadmin/admins', requireSuperAdmin, async (req, res) => {
  try {
    const admins = await User.find({}, '-password -passwordChangedAt').sort({ createdAt: -1 }).lean();

    const ids = admins.map(a => a._id);
    const auditActivity = await AuditLog.aggregate([
      { $match: { adminId: { $in: ids } } },
      { $sort:  { createdAt: -1 } },
      { $group: { _id: '$adminId', lastAction: { $first: '$action' }, lastSeen: { $first: '$createdAt' } } },
    ]);
    const seenMap = {};
    auditActivity.forEach(l => { seenMap[l._id.toString()] = l; });

    const result = admins.map(a => ({
      ...a,
      lastSeen:   seenMap[a._id.toString()]?.lastSeen   || a.lastSeen   || null,
      lastAction: seenMap[a._id.toString()]?.lastAction || a.lastAction || null,
    }));

    res.json(result);
  } catch (err) {
    console.error('GET /api/superadmin/admins:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/superadmin/admins/:id/block', requireSuperAdmin, async (req, res) => {
  try {
    const blocked = (req.body || {}).blocked === true || (req.body || {}).blocked === 'true';
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ error: "You can't block yourself" });
    }
    const user = await User.findByIdAndUpdate(
      req.params.id, { $set: { blocked } }, { new: true, select: '-password' }
    );
    if (!user) return res.status(404).json({ error: 'Admin not found' });
    await audit(req, blocked ? 'BLOCK_ADMIN' : 'UNBLOCK_ADMIN', {
      targetId: user._id, targetName: user.name, targetEmail: user.email,
    });
    res.json({ success: true, blocked: user.blocked });
  } catch (err) {
    console.error('POST /api/superadmin/admins/:id/block:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/superadmin/admins/:id', requireSuperAdmin, async (req, res) => {
  try {
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ error: "You can't delete your own account" });
    }
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) return res.status(404).json({ error: 'Admin not found' });
    await audit(req, 'DELETE_ADMIN', { targetName: user.name, targetEmail: user.email });
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/superadmin/admins/:id:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/superadmin/admins/:id/role', requireSuperAdmin, async (req, res) => {
  try {
    const { role } = req.body || {};
    if (typeof role !== 'string' || !['admin', 'superadmin'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    // Stops the last super admin from accidentally demoting themselves
    // and leaving the system with nobody who can manage admins.
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ error: "You can't change your own role" });
    }
    const user = await User.findByIdAndUpdate(
      req.params.id, { $set: { role } }, { new: true, select: '-password' }
    );
    if (!user) return res.status(404).json({ error: 'Admin not found' });
    await audit(req, 'CHANGE_ROLE', { targetName: user.name, newRole: role });
    res.json({ success: true, role: user.role });
  } catch (err) {
    console.error('POST /api/superadmin/admins/:id/role:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/superadmin/audit', requireSuperAdmin, async (req, res) => {
  try {
    const page  = Math.max(1, parseInt(req.query.page, 10)  || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const filter = {};
    if (req.query.adminId !== undefined && req.query.adminId !== '') {
      if (!isObjectId(req.query.adminId)) return res.status(400).json({ error: 'Invalid adminId' });
      filter.adminId = req.query.adminId;
    }
    if (typeof req.query.action === 'string' && req.query.action) {
      filter.action = req.query.action;
    }

    const [logs, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.json({ logs, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error('GET /api/superadmin/audit:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/superadmin/db-stats', requireSuperAdmin, async (req, res) => {
  try {
    const [discussions, themes, announcements, donations, auditLogs, admins, visits, events, recaps, gallery] =
      await Promise.all([
        Discussion.countDocuments(), Theme.countDocuments(),
        Announcement.countDocuments(), Donation.countDocuments(),
        AuditLog.countDocuments(), User.countDocuments(), Visit.countDocuments(),
        Event.countDocuments(), Recap.countDocuments(), GalleryPhoto.countDocuments(),
      ]);
    res.json({ discussions, themes, announcements, donations, auditLogs, admins, visits, events, recaps, gallery });
  } catch (err) {
    console.error('GET /api/superadmin/db-stats:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

const CLEARABLE = {
  discussions:   () => Discussion.deleteMany({}),
  themes:        () => Theme.deleteMany({}),
  announcements: () => Announcement.deleteMany({}),
  donations:     () => Donation.deleteMany({}),
  auditlogs:     () => AuditLog.deleteMany({}),
  visits:        () => Visit.deleteMany({}),
  events: async () => {
    const docs = await Event.find({}, 'posterUrl').lean();
    for (const d of docs) await deleteCloudinaryImage(d.posterUrl);
    return Event.deleteMany({});
  },
  recaps: async () => {
    const docs = await Recap.find({}, 'images').lean();
    for (const d of docs) {
      for (const img of (d.images || [])) await deleteCloudinaryImage(img);
    }
    return Recap.deleteMany({});
  },
  gallery: async () => {
    const docs = await GalleryPhoto.find({}, 'imageUrl').lean();
    for (const d of docs) await deleteCloudinaryImage(d.imageUrl);
    return GalleryPhoto.deleteMany({});
  },
};

app.delete('/api/superadmin/db/:collection', requireSuperAdmin, async (req, res) => {
  try {
    const key = String(req.params.collection).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(CLEARABLE, key)) {
      return res.status(400).json({ error: 'Unknown or protected collection' });
    }
    const age = req.query.olderThan;
    if (age !== undefined && (typeof age !== 'string' || !/^[1-9]\d{0,4}$/.test(age) ||
        Number(age) > 36500 || ['themes', 'events', 'recaps', 'gallery'].includes(key))) {
      return res.status(400).json({ error: 'Invalid or unsupported age filter. No records were deleted.' });
    }
    const olderThanDays = Number(age || 0);
    let result;
    if (olderThanDays > 0) {
      const cutoff = new Date(Date.now() - olderThanDays * 86400000);
      const Model = { discussions: Discussion, announcements: Announcement, donations: Donation, auditlogs: AuditLog, visits: Visit }[key];
      if (!Model) return res.status(400).json({ error: 'Age filter unavailable' });
      result = await Model.deleteMany({ createdAt: { $lt: cutoff } });
    } else {
      result = await CLEARABLE[key]();
    }
    await audit(req, 'CLEAR_COLLECTION', { collection: key, deleted: result.deletedCount, olderThanDays: olderThanDays || 'all' });
    res.json({ success: true, deleted: result.deletedCount });
  } catch (err) {
    console.error('DELETE /api/superadmin/db/:collection:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


/* ═══════════════════════════════════════════════
   CRON JOBS
═══════════════════════════════════════════════ */

// Weekly cleanup — clears out expired announcements only.
// (Previously this also wiped every Theme of the Month and Lesson
// document each Thursday, which meant the theme never survived a
// full month. That was a bug, not intentional behaviour — fixed here.)
cron.schedule('0 0 * * 4', async () => {
  try {
    const now = new Date();
    const annResult = await Announcement.deleteMany({ expiresAt: { $ne: null, $lte: now } });
    console.log(`[CRON] Thursday cleanup — removed ${annResult.deletedCount} expired announcement(s)`);
  } catch (err) {
    console.error('[CRON] Thursday cleanup failed:', err);
  }
});

// FIX: keep-alive ping tightened from every 30 min to every 10 min.
// Render's free-tier web services sleep after ~15 min of no inbound
// HTTP traffic — a 30-min interval let the dyno sleep between pings,
// and once asleep this cron itself stops running (no live process to
// fire it), so the first real request after a gap would hit a cold
// dyno + a not-yet-reconnected Mongo client. This alone won't fully
// solve it if the app is idle for hours at a stretch — pair it with
// an external uptime monitor (UptimeRobot / cron-job.org) hitting
// /api/fund every 5–10 min, which can wake the dyno even while this
// process is asleep.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
cron.schedule('*/10 * * * *', async () => {
  try {
    const res = await fetch(`${SELF_URL}/api/fund`, { signal: AbortSignal.timeout(15000) });
    console.log(`[CRON] Keep-alive ping → ${res.status}`);
  } catch (err) {
    console.error('[CRON] Keep-alive ping failed:', err);
  }
});


/* ═══════════════════════════════════════════════
   404 FOR UNKNOWN API ROUTES + ERROR HANDLING
   Both must be registered after all routes.
═══════════════════════════════════════════════ */
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err instanceof multer.MulterError) {
    const messages = {
      LIMIT_FILE_SIZE:       'Image is too large — max 5MB per file.',
      LIMIT_FILE_COUNT:      'Too many images — max 10 per recap.',
      LIMIT_UNEXPECTED_FILE: 'Too many images, or the wrong upload field was used.',
    };
    return res.status(400).json({ error: messages[err.code] || err.message });
  }
  if (err && err.code === 'INVALID_FILE_TYPE') {
    return res.status(400).json({ error: err.message });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON in request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Server error' });
});


/* ═══════════════════════════════════════════════
   START
═══════════════════════════════════════════════ */
app.listen(PORT, () => {
  console.log(`\x1b[33m✦ Makeni Central SDA — server running on port ${PORT}\x1b[0m`);
});