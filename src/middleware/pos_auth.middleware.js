const net = require('net');
const rateLimit = require('express-rate-limit');
const { verifySession, PosSessionError } = require('../services/terminalSession.service');

/**
 * POS sessiya yoxlaması (bax: services/terminalSession.service.js).
 *
 * POS_AUTH_MODE:
 *   compat (defolt) — token gəlməyibsə sorğu köhnə qayda ilə keçir (köhnə POS-lar
 *                     işləsin), sayı 15 dəqiqədən bir loga yazılır. Token gəlibsə
 *                     tam yoxlanır: etibarsızdırsa 401, başqa restoranın
 *                     profileId-si yazılıbsa 403.
 *   strict          — token məcburidir.
 *
 * Uğurlu yoxlamadan sonra `req.terminal = { profileId, terminalId, isMaster, ... }`.
 * Tokensiz (compat) sorğuda `req.terminal = null`.
 */

const MODE = String(process.env.POS_AUTH_MODE || 'compat').trim().toLowerCase() === 'strict' ? 'strict' : 'compat';

const sendError = (res, status, code, message) =>
    res.status(status).json({ success: false, status: 'error', code, message });

const readBearer = (req) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    return header.slice(7).trim() || null;
};

/** profileId rəqəmdirsə id ilə, deyilsə username ilə müqayisə olunur (bəzi endpoint-lər hər ikisini qəbul edir) */
const matchesProfile = (value, session) => {
    const v = String(value).trim();
    if (v === '') return true;
    if (/^\d+$/.test(v)) return Number(v) === session.profileId;
    return v.toLowerCase() === String(session.username).toLowerCase();
};

const PROFILE_MISMATCH = 'Bu sessiya ilə başqa restoranın məlumatlarına giriş yoxdur.';

// compat rejimində tokensiz sorğuların sayı — strict-ə keçmək vaxtını bilmək üçün
const tokenless = new Map();
setInterval(() => {
    if (!tokenless.size) return;
    const summary = [...tokenless.entries()].map(([k, n]) => `${k}=${n}`).join(', ');
    console.warn(`⚠️  POS tokensiz sorğular (son 15 dəq): ${summary}`);
    tokenless.clear();
}, 15 * 60 * 1000).unref();

const recordTokenless = (req) => {
    const key = `${req.method} ${req.baseUrl}${req.path.split('/').slice(0, 2).join('/')}`;
    tokenless.set(key, (tokenless.get(key) || 0) + 1);
};

const authenticate = (required) => async (req, res, next) => {
    const token = readBearer(req);
    if (!token) {
        if (!required) {
            recordTokenless(req);
            req.terminal = null;
            return next();
        }
        return sendError(res, 401, 'token_missing', 'Sessiya tokeni tələb olunur. Terminala yenidən daxil olun.');
    }

    try {
        const session = await verifySession(token, req.ip);

        const bodyValues = [req.body?.profileId, req.body?.profile_id, req.query?.profileId, req.query?.profile_id];
        if (bodyValues.some((v) => v !== undefined && v !== null && !matchesProfile(v, session))) {
            return sendError(res, 403, 'profile_mismatch', PROFILE_MISMATCH);
        }

        req.terminal = session;
        return next();
    } catch (error) {
        if (error instanceof PosSessionError) return sendError(res, error.status, error.code, error.message);
        console.error('POS auth xətası:', error);
        return sendError(res, 500, 'server_error', 'Server xətası baş verdi.');
    }
};

/** POS endpoint-ləri — POS_AUTH_MODE-a tabedir */
const posAuth = authenticate(MODE === 'strict');

/** Rejimdən asılı olmayaraq token tələb edir (logout, sessiya yoxlaması) */
const requireTerminalSession = authenticate(true);

/** `router.param('profileId', checkProfileParam)` — URL-dəki profileId sessiyanın restoranı olmalıdır */
const checkProfileParam = (req, res, next, value) => {
    if (req.terminal && !matchesProfile(value, req.terminal)) {
        return sendError(res, 403, 'profile_mismatch', PROFILE_MISMATCH);
    }
    return next();
};

/** IP açarı: IPv6-da bir abunəçi bütün /64-ü idarə edir — hər ünvan ayrıca sayılmasın */
const ipKey = (req) => {
    const ip = String(req.ip || '').replace(/^::ffff:/i, '');
    if (!net.isIPv6(ip)) return ip;
    const [head, tail] = ip.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
    return `${full.slice(0, 4).map((h) => parseInt(h || '0', 16).toString(16)).join(':')}::/64`;
};

/** `terminal_id` (bazada int). Yalnız rəqəm: MySQL "12abc" və "1.2e1"-i də 12 sayır, limit isə ayrı sayardı */
const readTerminalId = (body) => {
    const raw = body?.terminal_id ?? body?.terminalId;
    const s = typeof raw === 'number' || typeof raw === 'string' ? String(raw).trim() : '';
    return /^\d{1,12}$/.test(s) ? String(Number(s)) : null;
};

/** 200 ilə uğursuzluq qaytaran köhnə endpoint-lər (POST /pos/profile) `res.locals.loginFailed = true` qoyur */
const failedLoginLimiter = (max, keyGenerator) => rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    skipSuccessfulRequests: true,
    keyGenerator,
    requestWasSuccessful: (req, res) => res.statusCode < 400 && !res.locals.loginFailed,
    message: {
        success: false,
        status: 'error',
        code: 'too_many_attempts',
        message: 'Çox sayda uğursuz giriş cəhdi. 15 dəqiqə sonra yenidən yoxlayın.'
    }
});

/**
 * Terminal şifrəsinin brute-force-una qarşı (yalnız UĞURSUZ cəhdlər sayılır, 15 dəqiqədə):
 *   - bir IP-dən 60 — terminal ID-dən və restoran adından asılı olmayaraq;
 *   - bir IP-dən eyni terminala 20.
 * Açarda restoran adı YOXDUR: MySQL adın sonundakı boşluğu, böyük/kiçik hərfi fərqləndirmir və adı
 * dəyişməklə sayğac hər dəfə sıfırlanırdı (2027-01-01). Real IP üçün TRUST_PROXY təyin olunmalıdır.
 */
const terminalLoginLimiter = [
    failedLoginLimiter(60, ipKey),
    failedLoginLimiter(20, (req) => `${ipKey(req)}|${readTerminalId(req.body) ?? 'x'}`),
    (req, res, next) => {
        const raw = req.body?.terminal_id ?? req.body?.terminalId;
        // Boş ID-ni kontroller özü cavablandırır (400 / köhnə format)
        if (raw === undefined || raw === null || raw === '' || readTerminalId(req.body)) return next();
        return sendError(res, 401, 'invalid_credentials', 'Terminal ID və ya şifrə yanlışdır.');
    },
];

/** Restoran hesabı ilə giriş (POST /auth/login) — bir IP-dən 15 dəqiqədə 20 uğursuz cəhd */
const accountLoginLimiter = failedLoginLimiter(20, ipKey);

module.exports = {
    POS_AUTH_MODE: MODE,
    posAuth,
    requireTerminalSession,
    checkProfileParam,
    terminalLoginLimiter,
    accountLoginLimiter,
};
