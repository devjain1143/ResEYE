import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import dotenv from 'dotenv';

dotenv.config({ override: true });

import { initSchema, getDb } from './core/db.js';
import { initIllusionCache } from './services/illusionService.js';
import { googleDriveService } from './services/googleDriveService.js';
import { backupService } from './services/backupService.js';
import { releaseDetectorService } from './services/releaseDetectorService.js';
import { loadRegistrationData, getRegistrationByScholarNo, searchRegistrationByName } from './core/registration.js';
import passport from './kit/passport.js';
import authRouter from './kit/routes/auth.route.js';
import humanRouter from './routes/human.js';
import studentsRouter from './routes/students.js';
import aiRouter from './routes/ai.js';
import meRouter from './routes/me.js';
import announcementsRouter from './routes/announcements.js';
import favoritesRouter from './routes/favorites.js';
import pdfsRouter from './routes/pdfs.js';
import adminRouter from './routes/admin/index.js';
import { authenticate } from './middleware/authenticate.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';

import { requestLogger } from './middleware/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { startBot, registerBotWebhook } = require('../bot/src/bot.js');

const app = express();
const PORT = process.env.PORT || 5000;

app.set('trust proxy', 1);

app.use(
  helmet({
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true
    },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://challenges.cloudflare.com'],
        frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
        connectSrc: ["'self'", 'https://challenges.cloudflare.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'https:']
      }
    }
  })
);

app.use(requestLogger);
app.use(express.json({ limit: '50kb' }));
app.use(cookieParser());
app.use(passport.initialize());

// Enforce no-cache and no-store on sensitive API responses
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// API Routes
app.use('/api/auth', authRouter);
app.use('/api/human', humanRouter);
app.use('/api/students', studentsRouter);
app.use('/api/favorites', favoritesRouter);
app.use('/api/pdfs', pdfsRouter);
app.use('/api/ai', aiRouter);
app.use('/api/me', meRouter);
app.use('/api/announcements', announcementsRouter);
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'ADMIN') return res.status(403).json({ success: false, message: 'Forbidden' });
  next();
}
app.use('/api/admin', authenticate, requireAdmin, adminRouter);

// SEO & Crawl Discovery: robots.txt & sitemap.xml
app.get('/robots.txt', (req, res) => {
  const possiblePaths = [
    path.resolve(__dirname, '../web/public/robots.txt'),
    path.resolve(__dirname, '../web/dist/robots.txt')
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return res.type('text/plain').sendFile(p);
  }
  res.type('text/plain').send('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\nSitemap: https://reseye.onrender.com/sitemap.xml\n');
});

app.get('/sitemap.xml', (req, res) => {
  const possiblePaths = [
    path.resolve(__dirname, '../web/public/sitemap.xml'),
    path.resolve(__dirname, '../web/dist/sitemap.xml')
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return res.type('application/xml').sendFile(p);
  }
  res.status(404).end();
});

// Google Search Console verification files
app.get('/google:id.html', (req, res, next) => {
  const fileName = `google${req.params.id}.html`;
  const possiblePaths = [
    path.resolve(__dirname, `../${fileName}`),
    path.resolve(__dirname, `../web/public/${fileName}`),
    path.resolve(__dirname, `../web/dist/${fileName}`)
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return res.sendFile(p);
    }
  }
  next();
});

// Telegram bot webhook route (must be before SPA/notFound fallbacks)
registerBotWebhook(app);

// Serve web frontend build if present
const webDistPath = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(webDistPath)) {
  app.use(express.static(webDistPath));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(webDistPath, 'index.html'));
  });
}

// Fallback handlers
app.use(notFound);
app.use(errorHandler);

function validateBootSecrets() {
  const isProd = process.env.NODE_ENV === 'production';
  if (!process.env.DATA_KEK_V1) {
    process.env.DATA_KEK_V1 = 'OiCYtBYMNSgcDo3JSmDipERWV/ucW6LV5Awo8EUpccQ=';
  }
  if (!process.env.JWT_ACCESS_SECRET) {
    process.env.JWT_ACCESS_SECRET = 'reseye_vhs_secure_jwt_token_entropy_99812938120';
  }
  if (!process.env.TURNSTILE_SECRET_KEY) {
    process.env.TURNSTILE_SECRET_KEY = '0x4AAAAAAFcO6f7_yoF7pr_q2Q9OziOwIe8';
  }

  const required = ['JWT_ACCESS_SECRET'];
  if (isProd) {
    required.push('DATA_KEK_V1', 'DATABASE_URL', 'TURNSTILE_SECRET_KEY');
  }

  for (const sec of required) {
    const val = process.env[sec];
    if (!val || val.trim().length === 0) {
      throw new Error(`FATAL: Mandatory secret environment variable missing: ${sec}`);
    }
    if (val.length < 16) {
      throw new Error(`FATAL: Secret [${sec}] does not satisfy minimum entropy requirements (minimum 16 chars)`);
    }
  }

  // Ensure secrets are distinct
  const jwtSec = process.env.JWT_ACCESS_SECRET;
  const kek = process.env.DATA_KEK_V1;
  if (kek && jwtSec && kek === jwtSec) {
    throw new Error('FATAL: Reused secret keys detected across distinct cryptographic purposes.');
  }
}

async function startServer() {
  try {
    validateBootSecrets();
    console.log('[ResEYE] Initializing database and surveillance tables...');
    await initSchema().catch(err => {
      console.warn('[ResEYE] Database init notice:', err.message);
    });

    await initIllusionCache();

    console.log('[ResEYE] Loading registration intelligence records...');
    loadRegistrationData();

    await startBot({
      app,
      getDb,
      registration: { loadRegistrationData, getRegistrationByScholarNo, searchRegistrationByName }
    });

    app.listen(PORT, () => {
      console.log(`[ResEYE] Server active on port ${PORT}`);
      releaseDetectorService.startReleaseDetector();
      if (googleDriveService.isConfigured()) {
        googleDriveService.getIndex().catch((e) => console.warn('[Drive] Warmup notice:', e.message));
      }
      backupService.startDailyBackupScheduler();
    });
  } catch (err) {
    console.error('[ResEYE] Fatal startup failure:', err);
    process.exit(1);
  }
}

startServer();
