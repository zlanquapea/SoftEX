import express, { type Express } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { createHash } from 'node:crypto';
import compression from 'compression';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { canViewChannel, canViewMeeting, canViewTask } from './access.js';
import { openDatabase } from './db.js';
import { LocalFileStore, S3FileStore, type FileStore, type S3Settings } from './storage.js';
import type { AiClient, Config, Ctx, MailTransport } from './context.js';
import type { BillingConfig } from './plans.js';
import { createClaudeClient } from './ai.js';
import { startBackgroundJobs } from './jobs.js';
import { aiRouter } from './routes/ai.js';
import { integrationsRouter } from './routes/integrations.js';
import { ssoAdminRouter, ssoPublicRouter } from './routes/sso.js';
import { productivityRouter } from './routes/productivity.js';
import { scimAdminRouter, scimRouter } from './routes/scim.js';
import { billingRouter, operatorRouter, publicBillingRouter } from './routes/billing.js';
import { RealtimeHub } from './realtime.js';
import { expoPushTransport, webPushTransport, type MobilePushTransport, type PushTransport } from './push.js';
import type { BackupConfig } from './backup.js';
import { pushRouter } from './routes/push.js';
import { embedsRouter } from './routes/embeds.js';
import { workRouter } from './routes/work.js';
import { goalsRouter } from './routes/goals.js';
import { formsRouter, publicFormsRouter } from './routes/forms.js';
import { pagesRouter, publicPagesRouter } from './routes/pages.js';
import { dashboardsRouter } from './routes/dashboards.js';
import { canViewDoc } from './collab.js';
import { createWhisperClient, type SpeechToText } from './stt.js';
import { recordingsRouter } from './routes/recordings.js';
import { boardsRouter } from './routes/boards.js';
import { authRouter, authenticate, meRouter, requireAuth, tokenFrom } from './routes/auth.js';
import { channelsRouter } from './routes/channels.js';
import { homeRouter } from './routes/home.js';
import { appsRouter } from './routes/apps.js';
import { crmRouter } from './routes/crm.js';
import { accountingRouter } from './routes/accounting.js';
import { socialRouter } from './routes/social.js';
import { hrRouter } from './routes/hr.js';
import { inventoryRouter } from './routes/inventory.js';
import { attendanceRouter } from './routes/attendance.js';
import { knowledgeRouter } from './routes/knowledge.js';
import { calendarFeedRouter, meetingsRouter } from './routes/meetings.js';
import { projectsRouter } from './routes/projects.js';
import { tasksRouter } from './routes/tasks.js';
import { workspaceRouter } from './routes/workspace.js';
import { HttpError, errorHandler, originAllowed } from './util.js';

export interface AppOptions extends Partial<Omit<Config, 'billing' | 'backups'>> {
  billing?: Partial<BillingConfig>;
  backups?: Partial<BackupConfig>;
  /** Extra browser origins allowed to make changes; `*` matches one name part. */
  allowedOrigins?: string[];
  /** Express "trust proxy" setting: a hop count, true/false, or an address list. */
  trustProxy?: boolean | number | string;
  dbPath?: string;
  /** postgres://… to use PostgreSQL instead of the SQLite file at dbPath. */
  databaseUrl?: string;
  /** S3-compatible storage for uploaded files (otherwise they go to uploadDir). */
  s3?: S3Settings;
  files?: FileStore;
  staticDir?: string;
  /** Requests per minute per signed-in session (or per address when signed out) across the API (default 1200). */
  rateLimitPerMinute?: number;
  /** Requests per minute per client address across all its sessions (default five times the per-session limit). */
  rateLimitPerAddressPerMinute?: number;
  /** Start the in-process email/webhook/digest scheduler (default true; tests drive jobs manually). */
  startJobs?: boolean;
  anthropicApiKey?: string;
  mail?: MailTransport;
  ai?: AiClient;
  /** Speech-to-text for meeting recordings (tests pass a fake). */
  stt?: SpeechToText;
  /** An OpenAI-compatible transcription endpoint, e.g. https://api.openai.com/v1/audio/transcriptions or a self-hosted Whisper server. */
  sttUrl?: string;
  sttApiKey?: string;
  sttModel?: string;
  sttLanguage?: string;
  /** Web Push sender (default: the real push services); false turns push off. */
  push?: PushTransport | false;
  /** Phone-app push sender (default: the Expo push service); false turns it off. */
  mobilePush?: MobilePushTransport | false;
  /** Optional Expo access token for Expo's enhanced push security. */
  expoAccessToken?: string;
}

export interface SoftexApp {
  app: Express;
  server: Server;
  ctx: Ctx;
  /** Resolves when the database is migrated and realtime is connected to other servers. */
  ready: Promise<void>;
  close: () => Promise<void>;
}

export function createApp(options: AppOptions = {}): SoftexApp {
  const config: Config = {
    uploadDir: options.uploadDir ?? join(process.cwd(), 'data', 'uploads'),
    meetingBaseUrl: options.meetingBaseUrl ?? 'https://meet.jit.si',
    maxUploadBytes: options.maxUploadBytes ?? 25 * 1024 * 1024,
    secureCookies: options.secureCookies ?? false,
    publicUrl: (options.publicUrl ?? 'http://localhost:4000').replace(/\/$/, ''),
    allowedOrigins: options.allowedOrigins ?? [],
    smtpUrl: options.smtpUrl,
    mailFrom: options.mailFrom ?? 'Küü <no-reply@kuu.local>',
    secretKey: options.secretKey,
    clamav: options.clamav,
    allowPrivateWebhooks: options.allowPrivateWebhooks ?? false,
    aiModel: options.aiModel ?? 'claude-opus-5',
    registration: options.registration ?? 'open',
    mode: options.mode ?? 'self_hosted',
    operatorEmails: (options.operatorEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
    company: options.company ?? {},
    vapid: options.vapid,
    backups: {
      enabled: false,
      dir: join(process.cwd(), 'data', 'backups'),
      keep: 7,
      everyHours: 24,
      ...Object.fromEntries(Object.entries(options.backups ?? {}).filter(([, v]) => v !== undefined)),
    },
    billing: {
      priceStarter: 10,
      priceTeam: 25,
      priceOrganization: 60,
      trialDays: 14,
      trialAiRequests: 100,
      annualFactor: 10 / 12,
      paymentInstructions: '',
      ...options.billing,
    },
  };
  const db = openDatabase(options.databaseUrl ?? options.dbPath ?? join(process.cwd(), 'data', 'softex.db'));
  const hub = new RealtimeHub();
  const files: FileStore = options.files ?? (options.s3?.bucket ? new S3FileStore(options.s3) : new LocalFileStore(config.uploadDir));
  const ctx: Ctx = {
    db,
    files,
    hub,
    config,
    mail: options.mail,
    push: options.push === false ? undefined : (options.push ?? webPushTransport),
    mobilePush: options.mobilePush === false ? undefined : (options.mobilePush ?? expoPushTransport(options.expoAccessToken)),
    ai: options.ai ?? (options.anthropicApiKey ? createClaudeClient(options.anthropicApiKey, config.aiModel) : undefined),
    stt: options.stt ?? (options.sttUrl ? createWhisperClient({ url: options.sttUrl, apiKey: options.sttApiKey, model: options.sttModel, language: options.sttLanguage }) : undefined),
  };
  const stopJobs = options.startJobs === false ? () => {} : startBackgroundJobs(ctx);

  const app = express();
  app.disable('x-powered-by');
  // Behind a hosting proxy (Railway, Render, Fly, a load balancer) set trustProxy so rate limits see real client addresses.
  app.set('trust proxy', options.trustProxy ?? 'loopback');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    // Küü itself may use the microphone and screen sharing (voice notes, meeting recordings); nothing embedded may.
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), display-capture=(self), geolocation=(self)');
    // Over HTTPS, tell browsers never to fall back to plain HTTP for this site.
    if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    // Nothing the API returns is a page: a baseline that blocks everything. Routes that serve user files set their own, stricter-for-content policy.
    if (req.path.startsWith('/api') || req.path.startsWith('/scim')) res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    // Cookie sessions + mutating requests: reject cross-origin browser requests (CSRF defence in depth).
    // Allowed: the address the request came in on (directly or via a proxy's X-Forwarded-Host),
    // the configured public address, and any extra origins (dev tunnels such as Codespaces).
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin) {
      const origin = req.headers.origin;
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        /* not a URL: rejected below */
      }
      const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
      const hosts = [req.headers.host, forwarded].filter(Boolean);
      const sameHost = !!originHost && hosts.includes(originHost);
      if (!sameHost && !originAllowed(origin, [new URL(config.publicUrl).origin, ...config.allowedOrigins])) {
        return next(new HttpError(403, 'Cross-origin request rejected'));
      }
    }
    next();
  });
  // Abuse protection for the whole API: generous enough for normal use of the app
  // (which polls and reacts to live events), strict enough to blunt floods and scraping.
  // Smaller responses for low-bandwidth connections (§2 goal 6).
  app.use(compression());
  // Counted per signed-in session, not per address: a whole office, or a mobile network that puts
  // many phones behind one public address, would otherwise share one allowance. A higher ceiling
  // per address still caps floods, including clients that invent session cookies to dodge the limit.
  const perSession = options.rateLimitPerMinute ?? 1200;
  const limited = { error: 'Too many requests. Please slow down and try again shortly.' };
  const addressKey = (req: express.Request) => ipKeyGenerator(req.ip ?? '');
  const sessionKey = (req: express.Request) => {
    // Same parsing as authentication, so every spelling of one token shares one allowance.
    let token: string | undefined;
    try {
      token = tokenFrom(req);
    } catch {
      token = undefined; // a malformed cookie is not a session; it counts against the address
    }
    return token ? `s:${createHash('sha256').update(token).digest('base64url')}` : `a:${addressKey(req)}`;
  };
  app.use(
    ['/api', '/scim'],
    rateLimit({ windowMs: 60_000, limit: options.rateLimitPerAddressPerMinute ?? perSession * 5, keyGenerator: addressKey, standardHeaders: false, legacyHeaders: false, message: limited }),
    rateLimit({ windowMs: 60_000, limit: perSession, keyGenerator: sessionKey, standardHeaders: 'draft-8', legacyHeaders: false, message: limited }),
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', async (_req, res) => {
    await db.get('SELECT 1');
    res.json({ ok: true, time: new Date().toISOString() });
  });
  app.use('/api', authRouter(ctx));
  app.use('/api', ssoPublicRouter(ctx));
  app.use('/api', publicBillingRouter(ctx));
  app.use('/api', calendarFeedRouter(ctx));
  app.use('/api', publicFormsRouter(ctx));
  app.use('/api', publicPagesRouter(ctx));
  app.use('/scim/v2', express.json({ type: ['application/json', 'application/scim+json'], limit: '1mb' }), scimRouter(ctx));
  const api = express.Router();
  api.use(requireAuth(ctx));
  api.use(meRouter(ctx));
  api.use(pushRouter(ctx));
  api.use(embedsRouter(ctx));
  api.use(workRouter(ctx));
  api.use(goalsRouter(ctx));
  api.use(formsRouter(ctx));
  api.use(pagesRouter(ctx));
  api.use(dashboardsRouter(ctx));
  api.use(boardsRouter(ctx));
  api.use(recordingsRouter(ctx));
  api.use(homeRouter(ctx));
  api.use(appsRouter(ctx));
  api.use(crmRouter(ctx));
  api.use(accountingRouter(ctx));
  api.use(socialRouter(ctx));
  api.use(hrRouter(ctx));
  api.use(attendanceRouter(ctx));
  api.use(inventoryRouter(ctx));
  api.use(channelsRouter(ctx));
  api.use(projectsRouter(ctx));
  api.use(tasksRouter(ctx));
  api.use(knowledgeRouter(ctx));
  api.use(meetingsRouter(ctx));
  api.use(workspaceRouter(ctx));
  api.use(ssoAdminRouter(ctx));
  api.use(integrationsRouter(ctx));
  api.use(aiRouter(ctx));
  api.use(productivityRouter(ctx));
  api.use(scimAdminRouter(ctx));
  api.use(billingRouter(ctx));
  api.use(operatorRouter(ctx));
  app.use('/api', api);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // Live updates connect back to the public address; spelled out so the policy does not allow any other websocket host.
  const publicOrigin = new URL(config.publicUrl);
  const socketOrigin = `${publicOrigin.protocol === 'https:' ? 'wss' : 'ws'}://${publicOrigin.host}`;
  const connectSrc = config.secureCookies ? `'self' ${socketOrigin}` : "'self' ws: wss:";
  const staticDir = options.staticDir;
  let indexHtml: string | undefined;
  if (staticDir && existsSync(join(staticDir, 'index.html'))) {
    app.use(
      express.static(staticDir, {
        index: false,
        maxAge: '1h',
        setHeaders: (res, path) => {
          // Hashed bundles never change; the service worker must always be revalidated so fixes reach installed apps.
          if (/[\\/]assets[\\/]/.test(path)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          else if (/[\\/]sw\.js$/.test(path)) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get(/^\/(?!api|ws|scim).*/, (_req, res) => {
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          // Video link previews: thumbnails from the providers' image hosts, players from their embed pages.
          "img-src 'self' data: blob: https://i.ytimg.com https://i.vimeocdn.com https://*.loom.com https://*.loomcdn.com https://*.tiktokcdn.com https://*.tiktokcdn-us.com",
          "media-src 'self' blob: https:",
          'frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.loom.com https://www.tiktok.com https://www.facebook.com',
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
          "font-src 'self' https://fonts.gstatic.com",
          `connect-src ${connectSrc}`,
          "worker-src 'self'",
          "manifest-src 'self'",
          "frame-ancestors 'none'",
        ].join('; '),
      );
      // Link previews (WhatsApp, Facebook, LinkedIn) need absolute image addresses.
      indexHtml ??= readFileSync(join(staticDir, 'index.html'), 'utf8').replace(/content="\/brand\//g, `content="${config.publicUrl}/brand/`);
      res.type('html').setHeader('Cache-Control', 'no-cache');
      res.send(indexHtml);
    });
  }
  app.use(errorHandler);

  hub.onTyping = async (auth, channelId) => {
    const channel = await db.get('SELECT * FROM channels WHERE id = ?', channelId);
    if (!channel || !await canViewChannel(db, auth, channel)) return;
    const user = await db.get('SELECT name FROM users WHERE id = ?', auth.userId);
    await hub.publish(auth.workspaceId, { type: 'typing', channelId, userId: auth.userId, name: user?.name }, { kind: 'channel', channelId, exceptUserId: auth.userId });
  };

  // Realtime audiences are checked against the database for each connected client.
  hub.resolveAudience = async (_workspaceId, audience) => {
    switch (audience.kind) {
      case 'workspace':
        return () => true;
      case 'user':
        return (a) => a.userId === audience.userId;
      case 'channel': {
        const channel = await db.get('SELECT * FROM channels WHERE id = ?', audience.channelId);
        return (a) => !!channel && a.userId !== audience.exceptUserId && canViewChannel(db, a, channel);
      }
      case 'task': {
        const task = await db.get('SELECT * FROM tasks WHERE id = ?', audience.taskId);
        return (a) => !!task && canViewTask(db, a, task);
      }
      case 'meeting': {
        const meeting = await db.get('SELECT * FROM meetings WHERE id = ?', audience.meetingId);
        return (a) => !!meeting && canViewMeeting(db, a, meeting);
      }
      case 'doc':
        return (a) => canViewDoc(db, a, audience.key);
    }
  };
  // Events published inside a transaction go out once it commits.
  hub.defer = (fn) => db.afterCommit(fn);
  // With PostgreSQL, servers sharing the database pass events, sign-outs and presence to each other.
  const peers = db.peerLink();
  const ready = (async () => {
    await db.ready;
    if (peers) await hub.connectPeers(peers);
  })();
  ready.catch(() => {});

  const server = createServer(app);
  hub.attach(server, (req) => authenticate(ctx, req));

  let closing: Promise<void> | undefined;
  const close = () => (closing ??= (async () => {
    stopJobs();
    await ready.catch(() => {});
    await hub.close();
    server.closeIdleConnections();
    await new Promise<void>((resolve) => {
      // Give requests already in flight a moment to finish, then drop whatever is left.
      const force = setTimeout(() => server.closeAllConnections(), 5_000);
      server.close(() => {
        clearTimeout(force);
        resolve();
      });
    });
    await db.close();
  })());

  return { app, server, ctx, ready, close };
}
