/**
 * Cloudflare WARP-dan gələn hər şey bağlıdır: 2027-01-01 hücumu oradan idi, müştərilərimiz WARP işlətmir.
 *
 * iPhone-un «iCloud Private Relay»i də Cloudflare ünvanlarından çıxır və onu real restoran sahibləri, qonaqlar
 * işlədir — bağlanmır. Ünvanlar warpRanges.json-dadır:
 *  - warp  — api.cloudflare.com/local-ip-ranges.csv (Relay-ə ayrılmış 2a09:bac2, 2a09:bac3, 2606:54c0, 2606:54c3
 *            blokları burada yoxdur);
 *  - relay — mask-api.icloud.com/egress-ip-ranges.csv, yalnız 104.28.0.0/14 daxilində.
 *
 * Söndürmək: WARP_BLOCK=off. Fayl üç serverdə eynidir: admin backend, superadmin, POS API.
 */
const net = require('net');
const ranges = require('./warpRanges.json');

const toList = (lines) => {
    const list = new net.BlockList();
    for (const cidr of lines.join(' ').split(' ')) {
        const [address, prefix] = cidr.split('/');
        list.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4');
    }
    return list;
};
const WARP = toList(ranges.warp);
const RELAY = toList(ranges.relay);

const MESSAGE = 'Bu şəbəkədən giriş bağlıdır. Telefonda və ya kompüterdə VPN / WARP açıqdırsa, onu söndürüb yenidən yoxlayın.';

/** Cloudflare-in təsdiqlədiyi IP. Müştərinin yaza bildiyi X-Forwarded-For / X-Real-IP nəzərə alınmır. */
function verifiedIp(req) {
    const peer = String(req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
    if (peer !== '::1' && !peer.startsWith('127.')) return peer;
    return String(req.headers['cf-connecting-ip'] || '').trim().replace(/^::ffff:/i, '');
}

function isWarp(ip) {
    const family = net.isIP(ip);
    if (!family || String(process.env.WARP_BLOCK || '').trim().toLowerCase() === 'off') return false;
    const type = family === 6 ? 'ipv6' : 'ipv4';
    return WARP.check(ip, type) && !RELAY.check(ip, type);
}

/** IP başına dəqiqədə bir qeyd — hücum vaxtı jurnal dolmasın */
const logged = new Map();
function logBlocked(ip, req) {
    const now = Date.now();
    if (now - (logged.get(ip) || 0) < 60 * 1000) return;
    if (logged.size > 2000) logged.clear();
    logged.set(ip, now);
    console.warn(`[warp] bağlandı ip=${ip} ${req.method} ${String(req.url).split('?')[0].slice(0, 120)}`);
}

function isBlocked(req) {
    const ip = verifiedIp(req);
    if (!isWarp(ip)) return false;
    logBlocked(ip, req);
    return true;
}

/** Express — CORS-dan sonra, gövdə oxunmazdan əvvəl */
const warpBlock = (req, res, next) =>
    isBlocked(req) ? res.status(403).json({ success: false, code: 'vpn_blocked', error: MESSAGE, message: MESSAGE }) : next();

/** Socket.IO `allowRequest` — socket sorğuları Express-dən keçmir */
const allowSocket = (req, callback) => (isBlocked(req) ? callback('vpn_blocked', false) : callback(null, true));

module.exports = { warpBlock, allowSocket, isWarp };
