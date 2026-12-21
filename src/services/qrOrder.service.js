const crypto = require('crypto');
const { pool } = require('../config/database');
const { verifyTableToken, guestTokenFor } = require('../utils/tableToken');
const { verifyQrUserToken, QrSessionError } = require('../utils/qrUserToken');
const qrGeo = require('./qrGeo.service');
const { outOfStockProductIds } = require('./productStock.service');
const { menuColumns } = require('../config/menuColumns');

/**
 * QR-dan masa sifarişi (bax: unipos-new-superadmin/docs/QR_ORDER_SOCKET_PLAN.md).
 *
 * Qonaq → POST /api/qr-orders → `qr_orders` (pending) → socket `/pos` →
 * restoranın master kassası → `qr:order:status` → qonağın `order:{uuid}` otağı.
 *
 * Rejim restoranın icazəsindən (superadmin):
 *   manual — POS bildirişlərinə düşür, ofisiant təsdiqləyib masanı ÖZÜ seçir.
 *            Ona görə masa QR-ı məcburi deyil: adi menyudan (`qr.unipos.tech/<restoran>`)
 *            da sifariş vermək olar — masasız (`table_id = 0`) gedir.
 *   direct — birbaşa həmin masaya düşür, ona görə YALNIZ masa QR-ı ilə (imzalı token).
 * QR menyu hesabı ilə daxil olmuş qonağın məlumatı (`customer`) istəyə bağlıdır.
 *
 * Otaqlar (heç vaxt `emit` hamıya getmir):
 *   restaurant:{profileId}         — restoranın bütün kassaları
 *   restaurant:{profileId}:master  — sifarişi qəbul edən kassa
 *   order:{orderUuid}              — sifarişi verən qonaq
 */

const STATUS = {
    PENDING: 'pending',     // yaradılıb, kassa hələ ack verməyib
    DELIVERED: 'delivered', // kassa aldı (ack), təsdiq / yazılma gözlənilir
    ACCEPTED: 'accepted',   // kassanın bazasına yazıldı
    REJECTED: 'rejected',   // ofisiant rədd etdi
    FAILED: 'failed',       // kassa yaza bilmədi
    EXPIRED: 'expired',     // kassa vaxtında qoşulmadı
    CANCELLED: 'cancelled', // qonaq özü ləğv etdi (kassa təsdiqləməmişdən əvvəl)
};
const FINAL_STATUSES = new Set([STATUS.ACCEPTED, STATUS.REJECTED, STATUS.FAILED, STATUS.EXPIRED, STATUS.CANCELLED]);
// Qonaq yalnız kassa hələ təsdiqləməyibsə ləğv edə bilər
const CANCELLABLE_STATUSES = [STATUS.PENDING, STATUS.DELIVERED];
const CANCEL_REASON = 'Qonaq sifarişi ləğv etdi';

const PENDING_TTL_MINUTES = 15;
const ACK_TIMEOUT_MS = 10000;
const ORDER_LIMIT = { count: 5, minutes: 10 }; // bir masadan (masasızda bir IP-dən) 10 dəqiqədə ən çox 5 sifariş

const MAX_LINES = 50;
const MAX_QUANTITY = 99;
const MAX_MODIFIER_COUNT = 20;
const MAX_TEXT = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const restaurantRoom = (profileId) => `restaurant:${profileId}`;
const masterRoom = (profileId) => `restaurant:${profileId}:master`;
const orderRoom = (orderUuid) => `order:${orderUuid}`;

let posNsp = null;
let guestNsp = null;
const attachNamespaces = ({ pos, guest }) => {
    posNsp = pos;
    guestNsp = guest;
};

class QrOrderError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const money = (value) => Math.round(Number(value || 0) * 100) / 100;
const cleanText = (value) => {
    const text = String(value ?? '').trim().slice(0, MAX_TEXT);
    return text || null;
};
const parsePayload = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

/* ==================================================
   RESTORAN / MASA
================================================== */

/**
 * `is_qr_order_*` sütunlarını superadmin panel əlavə edir. Hələ əlavə olunmayıbsa
 * `SELECT *` xəta vermir, sadəcə sahə olmur — sifariş bağlı sayılır.
 *
 * İkisi də 1-dirsə `manual` üstündür — POS da belə seçir (kassirin nəzarəti qalsın).
 */
const qrOrderMode = (profile) => {
    if (Number(profile?.is_qr_order_manual) === 1) return 'manual';
    if (Number(profile?.is_qr_order_direct) === 1) return 'direct';
    return null;
};

const getProfile = async (profileId) => {
    const [rows] = await pool.execute('SELECT * FROM profiles WHERE id = ? LIMIT 1', [profileId]);
    return rows[0] || null;
};

/** Masasız (manual) sifariş — restoran QR menyunun ünvanındakı istifadəçi adından */
const getProfileByUsername = async (username) => {
    const name = String(username || '').trim();
    if (!name) return null;
    const [rows] = await pool.execute('SELECT * FROM profiles WHERE username = ? LIMIT 1', [name]);
    return rows[0] || null;
};

const NO_TABLE = { id: 0, name: null };
const NO_HALL = { id: 0, name: null };

/**
 * "Gəlib götürəcəm" (takeaway): yalnız masasız QR-da, `manual` rejimdə (kassa təsdiqləyir)
 * və superadmin `is_qr_takeaway`-i açıbsa. Masa və radius yoxdur — qonaq evdən də sifariş
 * verə bilər, ona görə QR hesabı (WhatsApp kodu ilə təsdiqlənmiş nömrə) məcburidir.
 */
const takeawayAllowed = (profile, mode) => mode === 'manual' && Number(profile?.is_qr_takeaway) === 1;

/**
 * Çatdırılma: takeaway ilə eyni şərtlər (masasız QR, manual, QR hesabı) + superadmin `is_qr_delivery`.
 * Haqq və minimum sifariş restoranın ayarıdır; zona (radius) yalnız qonaq nöqtə göndərəndə yoxlanır.
 */
const deliveryAllowed = (profile, mode) => mode === 'manual' && Number(profile?.is_qr_delivery) === 1;
const deliverySettings = (profile) => ({
    fee: money(profile?.qr_delivery_fee),
    minOrder: money(profile?.qr_delivery_min_order),
    radius: Math.max(0, Number(profile?.qr_delivery_radius) || 0),
});
const MAX_ADDRESS = 200;
const MAX_ADDRESS_DETAILS = 100;
/**
 * Qonaq sayı: superadmin `is_qr_guest_count`-i açıbsa QR səbətində qonaq (masaya sifarişdə)
 * neçə nəfər olduğunu seçməlidir — MƏCBURİDİR (1–99). Bağlıdırsa klientin göndərdiyi say nəzərə alınmır.
 * Rejimdən (manual / direct) asılı deyil; takeaway / çatdırılmada soruşulmur.
 */
const guestCountAllowed = (profile, mode) => Boolean(mode) && Number(profile?.is_qr_guest_count) === 1;

/**
 * Sifariş üçün QR hesabına giriş məcburidir: superadmin `is_qr_order_login`-i açıbsa HƏR sifariş növündə
 * (masa QR-ı, masasız, takeaway, çatdırılma) qonaq daxil olmalıdır. Bağlıdırsa yalnız takeaway / çatdırılmada.
 */
const loginRequired = (profile) => Number(profile?.is_qr_order_login) === 1;

const fmtMoney = (value) => money(value).toFixed(2);

/** Çatdırılma ünvanı: mətn məcburidir; telefonun yeri (nöqtə) istəyə bağlı — kuryer üçün xəritə linki */
const resolveDelivery = async (profile, raw) => {
    const address = String(raw?.address ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_ADDRESS);
    if (address.length < 5) {
        throw new QrOrderError(400, 'address_required', 'Çatdırılma ünvanını yazın.');
    }
    const details = String(raw?.details ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_ADDRESS_DETAILS) || null;

    const zone = await qrGeo.checkDeliveryZone(profile, raw?.location);
    if (!zone.ok) {
        throw new QrOrderError(403, 'outside_delivery_zone',
            `Ünvanınız çatdırılma zonasından kənardadır (${(zone.distance / 1000).toFixed(1)} km).`);
    }
    return {
        address,
        details,
        // Çatdırılma nöqtəsi — qonağın özünün paylaşdığı ünvan yeri (restoranda olma yoxlaması deyil)
        location: zone.point,
        mapUrl: zone.point ? `https://www.google.com/maps?q=${zone.point.lat},${zone.point.lng}` : null,
        distance: zone.distance,
    };
};
const MAX_PICKUP_MINUTES = 12 * 60;

/** "Ən tez" → null; əks halda indidən N dəqiqə sonra (klient saatına güvənilmir). */
const pickupTime = (raw) => {
    if (raw == null || raw === '' || Number(raw) === 0) return null;
    const minutes = Number(raw);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_PICKUP_MINUTES) {
        throw new QrOrderError(400, 'invalid_pickup_time', 'Götürmə vaxtı yanlışdır.');
    }
    return new Date(Date.now() + minutes * 60 * 1000);
};

/** Bakı vaxtı ilə "14:30" — köhnə POS qeyddən oxusun deyə */
const bakuClock = (date) =>
    date.toLocaleTimeString('en-GB', { timeZone: 'Asia/Baku', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * QR menyu hesabı (`Authorization: Bearer <qr_user token>`, bax: qr_auth.controller).
 * Token yoxdursa / etibarsızdırsa `null` — masa sifarişi üçün hesab məcburi deyil.
 */
const resolveCustomer = async (authHeader) => {
    const match = /^Bearer\s+(.+)$/i.exec(String(authHeader || ''));
    if (!match) return null;
    let user;
    try {
        // Şifrə dəyişəndən sonra köhnə token (digər cihaz) burada da keçmir
        ({ user } = await verifyQrUserToken(match[1]));
    } catch (error) {
        if (error instanceof QrSessionError) return null;
        throw error;
    }
    return { id: Number(user.id), name: user.ad, surname: user.soyad, phone: user.nomre };
};

/** QR tokenindən masanı tapır. Masa başqa zala köçürülübsə, cari zal götürülür. */
const resolveTable = async (token, username) => {
    let ids;
    try {
        ids = verifyTableToken(token);
    } catch (err) {
        if (err.code === 'QR_SECRET_MISSING') throw new QrOrderError(503, 'qr_not_configured', 'QR sifarişi hələ qurulmayıb.');
        throw err;
    }
    if (!ids) throw new QrOrderError(400, 'invalid_table', 'QR kod etibarsızdır.');

    const profile = await getProfile(ids.profileId);
    if (!profile) throw new QrOrderError(404, 'invalid_table', 'QR kod etibarsızdır.');
    if (username && String(profile.username || '').toLowerCase() !== String(username).toLowerCase()) {
        throw new QrOrderError(404, 'invalid_table', 'QR kod bu restorana aid deyil.');
    }

    const [tables] = await pool.execute(
        'SELECT id, name, hall_id FROM tables WHERE id = ? AND profile_id = ? AND is_active = 1 LIMIT 1',
        [ids.tableId, profile.id]
    );
    const table = tables[0];
    if (!table) throw new QrOrderError(404, 'table_not_found', 'Masa tapılmadı və ya aktiv deyil.');

    let hall = { id: 0, name: null };
    if (Number(table.hall_id)) {
        const [halls] = await pool.execute(
            'SELECT id, name FROM table_groups WHERE id = ? AND profile_id = ? LIMIT 1',
            [table.hall_id, profile.id]
        );
        if (halls[0]) hall = { id: Number(halls[0].id), name: halls[0].name };
    }

    return { profile, table: { id: Number(table.id), name: table.name }, hall };
};

const isRestaurantOnline = async (profileId) => {
    if (!posNsp) return false;
    const sockets = await posNsp.in(masterRoom(profileId)).fetchSockets();
    return sockets.length > 0;
};

/**
 * QR menyu masa səhifəsi üçün: masa, zal, rejim, restoran onlayndırmı.
 * `location` — sifarişdə qonağın yeri tələb olunurmu (radius, bax: qrGeo.service).
 */
const describeTable = async ({ token, username }) => {
    const { profile, table, hall } = await resolveTable(token, username);
    const mode = qrOrderMode(profile);
    return {
        restaurant: { id: profile.id, username: profile.username, name: profile.restaurant_name },
        table,
        hall,
        mode,
        // Səbətdə qonaq sayı soruşulsun (bax: guestCountAllowed)
        guestCount: guestCountAllowed(profile, mode),
        // Sifariş üçün hesaba giriş məcburidir (bax: loginRequired)
        loginRequired: Boolean(mode) && loginRequired(profile),
        location: mode ? await qrGeo.describeLocationRule(profile, false) : { required: false, radius: 0 },
        online: await isRestaurantOnline(profile.id),
    };
};

/**
 * Masa QR-ı olmadan açılan menyu üçün: restoranda masasız sifariş mümkündürmü.
 * `tableless` yalnız `manual` rejimdə true-dur — qonaq boş masalardan birini seçir
 * (GET .../tables), ofisiant POS-da təsdiqləyir və lazım olsa dəyişir.
 */
const describeRestaurant = async ({ username }) => {
    const profile = await getProfileByUsername(username);
    if (!profile) throw new QrOrderError(404, 'restaurant_not_found', 'Restoran tapılmadı.');
    const mode = qrOrderMode(profile);
    const tableless = mode === 'manual';
    return {
        restaurant: { id: profile.id, username: profile.username, name: profile.restaurant_name },
        table: null,
        hall: null,
        mode,
        tableless,
        // "Gəlib götürəcəm" seçimi (bax: takeawayAllowed)
        takeaway: takeawayAllowed(profile, mode),
        // Çatdırılma: { fee, minOrder, radius } və ya null (bax: deliveryAllowed)
        delivery: deliveryAllowed(profile, mode) ? deliverySettings(profile) : null,
        // Səbətdə qonaq sayı soruşulsun (bax: guestCountAllowed)
        guestCount: guestCountAllowed(profile, mode),
        // Sifariş üçün hesaba giriş məcburidir (bax: loginRequired)
        loginRequired: Boolean(mode) && loginRequired(profile),
        location: tableless ? await qrGeo.describeLocationRule(profile, true) : { required: false, radius: 0 },
        online: await isRestaurantOnline(profile.id),
    };
};

/* ==================================================
   BOŞ MASALAR (masasız sifarişdə qonaq seçir)
================================================== */

// Kassa çekləri buluda ~2 saniyəyə sinxron edir (POS SyncService). Sinxron alınmayıb
// "açıq" qalmış köhnə çek masanı əbədi dolu göstərməsin deyə yalnız son 24 saat sayılır.
const OPEN_CHECK_HOURS = 24;

const openCheckClause = `
    SELECT 1 FROM orders o
     WHERE o.profile_id = t.profile_id AND o.table_id = t.id AND o.status = 1
       AND o.deleted_at IS NULL AND o.start_date >= NOW() - INTERVAL ${OPEN_CHECK_HOURS} HOUR`;

const toTableItem = (row) => ({
    id: Number(row.id),
    name: row.name,
    hall: Number(row.hall_id) && row.hall_name ? { id: Number(row.hall_id), name: row.hall_name } : null,
});

/** Restoranın aktiv və hazırda açıq çeki olmayan masaları — zal, sonra masa sırası ilə */
const listFreeTables = async ({ username }) => {
    const profile = await getProfileByUsername(username);
    if (!profile) throw new QrOrderError(404, 'restaurant_not_found', 'Restoran tapılmadı.');
    if (qrOrderMode(profile) !== 'manual') return { tables: [] };

    const [rows] = await pool.execute(
        `SELECT t.id, t.name, t.hall_id, g.name AS hall_name
           FROM tables t
           LEFT JOIN table_groups g ON g.id = t.hall_id AND g.profile_id = t.profile_id
          WHERE t.profile_id = ? AND t.is_active = 1 AND NOT EXISTS (${openCheckClause})
          ORDER BY COALESCE(g.ordering, 0), g.id, t.ordering, t.id`,
        [profile.id]
    );
    return { tables: rows.map(toTableItem) };
};

/**
 * Masasız sifarişdə qonağın seçdiyi masa. Masa bu restorana aid, aktiv və boş olmalıdır.
 * Bu masa İPUCUDUR: ofisiant POS-da təsdiqləyir (`tableSource: 'guest'`).
 */
const resolveGuestTable = async (profileId, rawTableId) => {
    const tableId = Number.parseInt(rawTableId, 10);
    if (!Number.isInteger(tableId) || tableId <= 0) {
        throw new QrOrderError(400, 'invalid_table_choice', 'Masa düzgün seçilməyib.');
    }
    const [rows] = await pool.execute(
        `SELECT t.id, t.name, t.hall_id, g.name AS hall_name, EXISTS (${openCheckClause}) AS busy
           FROM tables t
           LEFT JOIN table_groups g ON g.id = t.hall_id AND g.profile_id = t.profile_id
          WHERE t.id = ? AND t.profile_id = ? AND t.is_active = 1
          LIMIT 1`,
        [tableId, profileId]
    );
    const row = rows[0];
    if (!row) throw new QrOrderError(404, 'invalid_table_choice', 'Seçilən masa tapılmadı. Siyahını yeniləyin.');
    if (Number(row.busy)) throw new QrOrderError(409, 'table_busy', 'Bu masa artıq doludur. Başqa masa seçin.');
    const item = toTableItem(row);
    return {
        table: { id: item.id, name: item.name },
        hall: item.hall || NO_HALL,
    };
};

/* ==================================================
   SƏBƏT → SİFARİŞ (qiymətlər serverdə hesablanır)
================================================== */

const normalizeLines = (items) => {
    if (!Array.isArray(items) || items.length === 0) {
        throw new QrOrderError(400, 'empty_cart', 'Səbət boşdur.');
    }
    if (items.length > MAX_LINES) {
        throw new QrOrderError(400, 'too_many_items', `Bir sifarişdə ən çox ${MAX_LINES} sətir ola bilər.`);
    }
    return items.map((raw) => {
        const productId = Number.parseInt(raw?.productId ?? raw?.product_id, 10);
        const quantity = Number.parseInt(raw?.quantity ?? 1, 10);
        if (!Number.isInteger(productId) || productId <= 0) {
            throw new QrOrderError(400, 'invalid_item', 'Məhsul düzgün deyil.');
        }
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
            throw new QrOrderError(400, 'invalid_quantity', `Say 1 ilə ${MAX_QUANTITY} arasında olmalıdır.`);
        }
        const modifiers = Array.isArray(raw?.modifiers) ? raw.modifiers : [];
        const modifierCounts = new Map();
        modifiers.forEach((m) => {
            const id = Number.parseInt(m?.id, 10);
            const count = Number.parseInt(m?.count ?? 1, 10);
            if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(count) || count < 1 || count > MAX_MODIFIER_COUNT) {
                throw new QrOrderError(400, 'invalid_modifier', 'Əlavə seçim düzgün deyil.');
            }
            modifierCounts.set(id, (modifierCounts.get(id) || 0) + count);
        });
        return { productId, quantity, comment: cleanText(raw?.comment), modifierCounts };
    });
};

/**
 * `costPrices` — restoranda superadmin «adi / maya qiymət seçimi»ni açıb (`is_qr_price_choice`) və qonaq
 * menyu girişində «maya qiyməti» seçib: maya yazılmış məhsul maya ilə satılır (qonaq menyuda yalnız onu
 * görüb). Maya 0-dırsa (yazılmayıb) adi qiymət. Açar bağlıdırsa klientin istəyi nəzərə alınmır.
 */
const buildOrderItems = async (profileId, lines, { costPrices = false } = {}) => {
    const productIds = [...new Set(lines.map((l) => l.productId))];
    // Əl ilə kilid (stop-list) — menyudan gizlənir; köhnə səbətdə qalsa da sifariş edilmir
    const hasLock = (await menuColumns()).has('products.is_locked');
    const [products] = await pool.query(
        `SELECT p.id, p.name, p.price, p.cost_price, p.product_type, p.is_hidden_qr, c.is_hidden_qr AS category_hidden_qr${hasLock ? ', p.is_locked' : ''}
           FROM products p
           LEFT JOIN categories c ON c.id = p.category_id
          WHERE p.profile_id = ? AND p.id IN (?)`,
        [profileId, productIds]
    );
    const productById = new Map(products.map((p) => [Number(p.id), p]));
    // Qalığı bitmiş məhsul (R6) — menyudan gizlənir, amma qonağın səbətində köhnə məhsul qala bilər.
    // Hesab alınmasa sifariş dayandırılmır (menyu kimi) — kassa onsuz da təsdiqləyir.
    let outOfStock = new Set();
    try {
        outOfStock = await outOfStockProductIds(profileId, { productIds });
    } catch (error) {
        console.error('[qr-order] out-of-stock:', error.message);
    }

    const [groups] = await pool.query(
        'SELECT id, product_id, name, selection_type, is_required, max_selections FROM product_modifiergroups WHERE profile_id = ? AND product_id IN (?)',
        [profileId, productIds]
    );
    let modifierItems = [];
    if (groups.length) {
        [modifierItems] = await pool.query(
            'SELECT id, modifier_group_id, name, price FROM product_modifieritems WHERE modifier_group_id IN (?)',
            [groups.map((g) => g.id)]
        );
    }

    return lines.map((line) => {
        const product = productById.get(line.productId);
        if (!product || Number(product.is_hidden_qr) === 1 || Number(product.category_hidden_qr) === 1) {
            throw new QrOrderError(400, 'product_unavailable', 'Səbətdəki məhsullardan biri artıq menyuda yoxdur.');
        }
        if (Number(product.is_locked) === 1) {
            throw new QrOrderError(400, 'product_unavailable', `"${product.name}" hal-hazırda mövcud deyil — səbətdən çıxarın.`);
        }
        if (outOfStock.has(Number(product.id))) {
            throw new QrOrderError(400, 'product_unavailable', `"${product.name}" bitib — səbətdən çıxarın.`);
        }
        if (product.product_type === 'timer') {
            throw new QrOrderError(400, 'product_unavailable', `"${product.name}" QR-dan sifariş edilə bilməz.`);
        }

        const productGroups = groups.filter((g) => Number(g.product_id) === line.productId);
        const modifiers = [];
        productGroups.forEach((group) => {
            const options = modifierItems.filter((i) => Number(i.modifier_group_id) === Number(group.id));
            const chosen = options.filter((o) => line.modifierCounts.has(Number(o.id)));
            if (Number(group.is_required) === 1 && chosen.length === 0) {
                throw new QrOrderError(400, 'modifier_required', `"${product.name}" üçün "${group.name}" seçilməlidir.`);
            }
            // POS-un ModifierModal qaydası: tək seçimdə yalnız bir variant (sayı
            // artırıla bilər); çoxlu seçimdə max_selections ÜMUMİ sayı məhdudlaşdırır.
            if (group.selection_type === 'single' && chosen.length > 1) {
                throw new QrOrderError(400, 'modifier_limit', `"${group.name}" üçün yalnız bir variant seçmək olar.`);
            }
            const limit = group.selection_type === 'single' ? 0 : Number(group.max_selections) || 0;
            const chosenCount = chosen.reduce((sum, o) => sum + line.modifierCounts.get(Number(o.id)), 0);
            if (limit > 0 && chosenCount > limit) {
                throw new QrOrderError(400, 'modifier_limit', `"${group.name}" üçün ən çox ${limit} seçim etmək olar.`);
            }
            chosen.forEach((o) => {
                modifiers.push({
                    id: Number(o.id),
                    name: o.name,
                    price: money(o.price),
                    count: line.modifierCounts.get(Number(o.id)),
                });
            });
        });
        if (modifiers.length !== line.modifierCounts.size) {
            throw new QrOrderError(400, 'invalid_modifier', `"${product.name}" üçün seçilən əlavə tapılmadı.`);
        }

        const unitPrice = money(costPrices && Number(product.cost_price) > 0 ? product.cost_price : product.price);
        const modifiersTotal = modifiers.reduce((sum, m) => sum + m.price * m.count, 0);
        return {
            product_id: Number(product.id),
            name: product.name,
            quantity: line.quantity,
            price: unitPrice,
            comment: line.comment,
            portion_name: null,
            modifiers,
            line_total: money(line.quantity * (unitPrice + modifiersTotal)),
        };
    });
};

/* ==================================================
   SİFARİŞ
================================================== */

const toPublicOrder = (row) => ({
    orderUuid: row.uuid,
    status: row.status,
    reason: row.reason || null,
    checkId: row.check_id ? Number(row.check_id) : null,
    // Qonaq hələ ləğv edə bilərmi (kassa təsdiqləməyib)
    cancellable: CANCELLABLE_STATUSES.includes(row.status),
    total: money(row.total),
    createdAt: row.created_at,
});

const findOrder = async (orderUuid) => {
    const [rows] = await pool.execute('SELECT * FROM qr_orders WHERE uuid = ? LIMIT 1', [orderUuid]);
    return rows[0] || null;
};

/**
 * Qonağın sifarişini yoxlayır, qiymətləri bazadan hesablayır, `qr_orders`-ə yazır
 * və kassaya göndərir. Kassanın cavabını gözləmir — status socket ilə gəlir.
 */
/**
 * Masa QR-ı varsa masa tokendən, yoxdursa (yalnız `manual` rejim) restoran `r`-dən.
 * Masasız sifarişdə masanı ofisiant POS-da təsdiqləyəndə seçir.
 */
const resolveOrderTarget = async (body) => {
    if (body?.token) {
        const target = await resolveTable(body.token, body.r);
        const mode = qrOrderMode(target.profile);
        if (!mode) throw new QrOrderError(403, 'qr_order_disabled', 'Bu restoranda QR-dan sifariş aktiv deyil.');
        return { ...target, mode };
    }

    const profile = await getProfileByUsername(body?.r);
    if (!profile) {
        throw new QrOrderError(400, 'table_required', 'Sifariş vermək üçün masadakı QR kodu skan edin.');
    }
    const mode = qrOrderMode(profile);
    if (!mode) throw new QrOrderError(403, 'qr_order_disabled', 'Bu restoranda QR-dan sifariş aktiv deyil.');
    // `direct` sifariş birbaşa masaya yazılır — masa bilinmədən olmaz
    if (mode !== 'manual') {
        throw new QrOrderError(400, 'table_required', 'Sifariş vermək üçün masadakı QR kodu skan edin.');
    }
    return { profile, table: NO_TABLE, hall: NO_HALL, mode };
};

const createOrder = async ({ body, ip, authHeader }) => {
    const { profile, table, hall, mode } = await resolveOrderTarget(body);
    const tableless = table.id === 0;
    const customer = await resolveCustomer(authHeader);

    if (Number(profile.is_menu_block) === 1) throw new QrOrderError(403, 'menu_blocked', 'Menyu hazırda bağlıdır.');
    if (!customer && loginRequired(profile)) {
        throw new QrOrderError(401, 'login_required', 'Sifariş vermək üçün hesabınıza daxil olun.');
    }

    // Sifariş növü: `table` (restoranda, defolt) | `takeaway` (gəlib götürəcəm) | `delivery` (çatdırılma).
    // Takeaway və çatdırılmada masa və radius yoxdur, QR hesabı (təsdiqlənmiş nömrə) məcburidir.
    const orderType = ['takeaway', 'delivery'].includes(body?.orderType) ? body.orderType : 'table';
    const takeaway = orderType === 'takeaway';
    const delivery = orderType === 'delivery';
    const offsite = takeaway || delivery;
    let pickupAt = null;
    let deliveryInfo = null;
    if (offsite) {
        if (!tableless || !(takeaway ? takeawayAllowed(profile, mode) : deliveryAllowed(profile, mode))) {
            throw takeaway
                ? new QrOrderError(403, 'takeaway_disabled', 'Bu restoranda gəlib götürmə sifarişi aktiv deyil.')
                : new QrOrderError(403, 'delivery_disabled', 'Bu restoranda çatdırılma aktiv deyil.');
        }
        if (!customer) {
            throw new QrOrderError(401, 'login_required', takeaway
                ? 'Gəlib götürmə sifarişi üçün hesabınıza daxil olun.'
                : 'Çatdırılma sifarişi üçün hesabınıza daxil olun.');
        }
        if (takeaway) pickupAt = pickupTime(body?.pickupMinutes);
        else deliveryInfo = await resolveDelivery(profile, body?.delivery);
    }

    // Qonaq sayı — superadmin açıbsa restoranda oturan üçün məcburidir (bax: guestCountAllowed)
    const askGuests = guestCountAllowed(profile, mode) && !offsite;
    const guestCount = askGuests ? Number.parseInt(body?.guestCount, 10) : null;
    if (askGuests && !(Number.isInteger(guestCount) && guestCount > 0 && guestCount < 100)) {
        throw new QrOrderError(400, 'guest_count_required', 'Neçə nəfər olduğunuzu seçin.');
    }

    // Təkrar göndəriş (iki dəfə basılma, şəbəkə kəsilməsi) eyni uuid ilə gəlir
    const requestedUuid = typeof body?.orderUuid === 'string' && UUID_RE.test(body.orderUuid)
        ? body.orderUuid.toLowerCase()
        : null;
    if (requestedUuid) {
        const existing = await findOrder(requestedUuid);
        if (existing) {
            if (Number(existing.profile_id) !== Number(profile.id) || Number(existing.table_id) !== table.id) {
                throw new QrOrderError(409, 'duplicate_order', 'Sifariş artıq mövcuddur.');
            }
            return { order: toPublicOrder(existing), guestToken: guestTokenFor(existing.uuid), created: false };
        }
    }

    if (!(await isRestaurantOnline(profile.id))) {
        throw new QrOrderError(409, 'restaurant_offline', 'Restoran hazırda onlayn sifariş qəbul etmir.');
    }

    // Radius: qonaq restoranın yanındadırmı (superadmin-də hansı QR növü üçün açılıbsa).
    // Takeaway və çatdırılmada yoxlanmır — qonaq restoranda deyil.
    const place = offsite ? { ok: true, distance: null } : await qrGeo.checkLocation(profile, tableless, body?.location);
    if (!place.ok) {
        throw place.code === 'location_required'
            ? new QrOrderError(400, 'location_required', 'Sifariş üçün yerinizi paylaşın: restoranda olduğunuz yoxlanılır.')
            : new QrOrderError(403, 'too_far', 'Restorandan uzaqdasınız. QR-dan sifariş yalnız restoranda verilə bilər.');
    }

    // Masasız sifariş: qonaq boş masalardan birini seçib (istəyə bağlı — köhnə klient göndərmir,
    // onda masanı ofisiant seçir). `qr_orders.table_id` 0 qalır: limit IP-yə görə gedir.
    const guestPick = tableless && !offsite && body?.tableId != null && body?.tableId !== ''
        ? await resolveGuestTable(profile.id, body.tableId)
        : null;
    const orderTable = guestPick ? guestPick.table : table;
    const orderHall = guestPick ? guestPick.hall : hall;
    let tableSource = null;
    if (!tableless) tableSource = 'qr';
    else if (guestPick) tableSource = 'guest';

    // Masalı sifariş masaya görə, masasız isə qonağın IP-sinə görə məhdudlaşır —
    // əks halda bütün masasız qonaqlar bir ortaq limiti paylaşardı
    const [[recent]] = await pool.execute(
        `SELECT COUNT(*) AS n FROM qr_orders
          WHERE profile_id = ? AND table_id = ? ${tableless ? 'AND guest_ip <=> ?' : ''}
            AND created_at >= NOW() - INTERVAL ${ORDER_LIMIT.minutes} MINUTE`,
        tableless ? [profile.id, 0, ip || null] : [profile.id, table.id]
    );
    if (Number(recent.n) >= ORDER_LIMIT.count) {
        throw new QrOrderError(429, 'too_many_orders', tableless
            ? 'Çox sifariş göndərildi. Bir az sonra yenidən cəhd edin.'
            : 'Bu masadan çox sifariş göndərildi. Bir az sonra yenidən cəhd edin.');
    }

    const costPrices = Number(profile.is_qr_price_choice) === 1 && body?.priceMode === 'cost';
    const items = await buildOrderItems(profile.id, normalizeLines(body?.items), { costPrices });
    const total = money(items.reduce((sum, i) => sum + i.line_total, 0));
    const deliveryFee = delivery ? deliverySettings(profile).fee : null;
    if (delivery) {
        const { minOrder } = deliverySettings(profile);
        if (minOrder > 0 && total < minOrder) {
            throw new QrOrderError(400, 'below_min_order', `Çatdırılma üçün minimum sifariş ${fmtMoney(minOrder)} ₼-dir.`);
        }
    }
    const orderUuid = requestedUuid || crypto.randomUUID();

    // Yeni POS `orderType`/`pickupAt`-ı oxuyur. Köhnə POS yalnız qeydi göstərir — kassir
    // sifarişin gəlib götürmə olduğunu və vaxtını oradan görsün.
    let note = cleanText(body?.note);
    let tag = null;
    if (takeaway) tag = `[GƏLİB GÖTÜRƏCƏK · ${pickupAt ? bakuClock(pickupAt) : 'ƏN TEZ'} · ${customer.phone || ''}]`;
    if (delivery) {
        const where = [deliveryInfo.address, deliveryInfo.details].filter(Boolean).join(', ');
        tag = `[ÇATDIRILMA · ${customer.phone || ''} · ${where}${deliveryFee ? ` · haqq ${fmtMoney(deliveryFee)} ₼` : ''}]`;
    }
    if (tag) note = note ? `${tag} ${note}` : tag;

    const payload = {
        v: 1,
        orderUuid,
        orderType,
        // Takeaway: qonağın istədiyi götürmə vaxtı (ISO); null — "ən tez"
        pickupAt: pickupAt ? pickupAt.toISOString() : null,
        // Çatdırılma: { address, details, location: {lat,lng}|null, mapUrl, distance }; haqq ayrıca
        // (`total` yalnız məhsullardır — POS çekin `delivery_fee`-sinə yazır)
        delivery: deliveryInfo,
        deliveryFee,
        mode,
        profileId: Number(profile.id),
        // Masa: `qr` — masa QR-ından (imzalı, dəqiq); `guest` — masasız QR-da qonaq özü seçib
        // (ipucu, ofisiant təsdiqləyir); null — masa yoxdur, POS "Masa seçilməyib" göstərir
        tableSource,
        hallId: tableSource ? orderHall.id : null,
        hallName: orderHall.name,
        tableId: tableSource ? orderTable.id : null,
        tableName: orderTable.name,
        // Radius yoxlanıbsa qonağın restorana məsafəsi (metr). Koordinatın özü saxlanmır.
        location: place.distance != null ? { distance: place.distance, accuracy: place.accuracy ?? null } : null,
        customer,
        // Menyu tipi — POS-un `priceMode`-u ilə eyni dəyərlər: `sale` (adi qiymət) | `cost` (maya qiyməti).
        // `cost` yalnız superadmin «Adi / maya qiymət seçimi» açıqdırsa və qonaq maya seçibsə; onda
        // `items[].price` də maya ilə hesablanıb. POS sifarişi bu tiplə açır (Maya → defolt taymer).
        priceMode: costPrices ? 'cost' : 'sale',
        // Qonaq sayı — superadmin `is_qr_guest_count` açıqdırsa restoranda oturan üçün HƏMİŞƏ doludur (1–99);
        // null — açar bağlıdır və ya takeaway / çatdırılma, POS özü soruşur
        guestCount,
        note,
        createdAt: new Date().toISOString(),
        items,
        total,
    };

    await pool.execute(
        `INSERT INTO qr_orders (uuid, profile_id, hall_id, table_id, customer_id, mode, status, payload, total, guest_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orderUuid, profile.id, hall.id, table.id, customer ? customer.id : null, mode,
            STATUS.PENDING, JSON.stringify(payload), total, ip || null]
    );

    const row = await findOrder(orderUuid);
    deliverOrder(row).catch((err) => console.error('QR order deliver error:', err));
    return { order: toPublicOrder(row), guestToken: guestTokenFor(orderUuid), created: true };
};

const notifyGuest = (row) => {
    if (guestNsp) guestNsp.to(orderRoom(row.uuid)).emit('qr:order:status', toPublicOrder(row));
};

/**
 * Sifarişi restoranın master kassasına göndərir. Otaqda bir neçə kassa olsa da
 * YALNIZ birinə gedir — eyni sifarişi iki kassa yazmasın. Ack gəlməsə sifariş
 * `pending` qalır və kassa yenidən qoşulanda təkrar göndərilir (eyni uuid).
 */
const deliverOrder = async (row) => {
    if (!posNsp || !row || row.status !== STATUS.PENDING) return false;
    const [target] = await posNsp.in(masterRoom(row.profile_id)).fetchSockets();
    if (!target) return false;

    const socket = posNsp.sockets.get(target.id);
    if (!socket) return false;

    let response;
    try {
        response = await socket.timeout(ACK_TIMEOUT_MS).emitWithAck('qr:order:new', parsePayload(row.payload));
    } catch {
        return false; // ack gəlmədi — pending qalır
    }
    if (!response || response.ok !== true) return false;

    const [result] = await pool.execute(
        'UPDATE qr_orders SET status = ?, delivered_at = NOW() WHERE uuid = ? AND status = ?',
        [STATUS.DELIVERED, row.uuid, STATUS.PENDING]
    );
    if (result.affectedRows) {
        notifyGuest(await findOrder(row.uuid));
    } else {
        // Göndərmə zamanı qonaq ləğv edibsə — kassa sifarişi artıq alıb, ona ayrıca bildirilir
        const current = await findOrder(row.uuid);
        if (current?.status === STATUS.CANCELLED) socket.emit('qr:order:cancel', cancelPayload(current));
    }
    return true;
};

const cancelPayload = (row) => ({
    orderUuid: row.uuid,
    profileId: Number(row.profile_id),
    reason: row.reason || CANCEL_REASON,
    cancelledAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : new Date().toISOString(),
});

/**
 * Qonaq sifarişi ləğv edir — yalnız kassa hələ təsdiqləməyibsə (`pending` / `delivered`).
 * Yeniləmə şərtlidir (WHERE status IN ...): kassanın təsdiqi ilə eyni anda gəlsə, hansı
 * birinci yazılıbsa o qalır; ikinci tərəf `already_final` alır.
 * Kassalara `qr:order:cancel` restoranın BÜTÜN kassalarına gedir (bildiriş siyahısı hər
 * kassada ola bilər); kassa sifarişi tanımırsa sadəcə nəzərə almır.
 */
const cancelOrder = async (orderUuid) => {
    const uuid = String(orderUuid || '').toLowerCase();
    const row = await findOrder(uuid);
    if (!row) throw new QrOrderError(404, 'order_not_found', 'Sifariş tapılmadı.');
    if (row.status === STATUS.CANCELLED) return toPublicOrder(row); // təkrar basılma

    const [result] = await pool.execute(
        `UPDATE qr_orders SET status = ?, reason = ?, resolved_at = NOW()
          WHERE uuid = ? AND status IN (?, ?)`,
        [STATUS.CANCELLED, CANCEL_REASON, uuid, ...CANCELLABLE_STATUSES]
    );
    const current = await findOrder(uuid);
    if (!result.affectedRows) {
        if (current?.status === STATUS.CANCELLED) return toPublicOrder(current);
        throw current?.status === STATUS.ACCEPTED
            ? new QrOrderError(409, 'order_already_accepted', 'Sifariş artıq təsdiqlənib — ləğv etmək üçün ofisiantla əlaqə saxlayın.')
            : new QrOrderError(409, 'order_not_cancellable', 'Bu sifarişi artıq ləğv etmək olmur.');
    }

    if (posNsp) posNsp.to(restaurantRoom(current.profile_id)).emit('qr:order:cancel', cancelPayload(current));
    notifyGuest(current);
    return toPublicOrder(current);
};

/** Kassa qoşulanda: vaxtı keçməmiş, hələ çatdırılmamış sifarişləri göndərir */
const flushPending = async (profileId) => {
    const [rows] = await pool.execute(
        `SELECT * FROM qr_orders
          WHERE profile_id = ? AND status = ? AND created_at >= NOW() - INTERVAL ${PENDING_TTL_MINUTES} MINUTE
          ORDER BY id ASC`,
        [profileId, STATUS.PENDING]
    );
    for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        if (!(await deliverOrder(row))) break; // kassa cavab vermirsə, qalanları sonrakı qoşulmaya
    }
};

/** Kassadan gələn `qr:order:status` */
const applyPosStatus = async (profileId, data) => {
    const orderUuid = String(data?.orderUuid || '').toLowerCase();
    const status = data?.status;
    if (![STATUS.ACCEPTED, STATUS.REJECTED, STATUS.FAILED].includes(status)) {
        return { ok: false, error: 'invalid_status' };
    }

    const row = await findOrder(orderUuid);
    // Başqa restoranın sifarişi bu kassa üçün "yoxdur"
    if (!row || Number(row.profile_id) !== Number(profileId)) return { ok: false, error: 'order_not_found' };
    if (FINAL_STATUSES.has(row.status)) {
        return row.status === status ? { ok: true } : { ok: false, error: 'already_final', status: row.status };
    }

    const checkId = Number.parseInt(data?.checkId, 10);
    await pool.execute(
        `UPDATE qr_orders SET status = ?, reason = ?, check_id = ?, resolved_at = NOW(),
                delivered_at = COALESCE(delivered_at, NOW())
          WHERE uuid = ?`,
        [status, cleanText(data?.reason), Number.isInteger(checkId) ? checkId : null, row.uuid]
    );
    notifyGuest(await findOrder(row.uuid));
    return { ok: true };
};

/** Vaxtında kassaya çatmayan sifarişlər — qonağa bildirilir */
const expirePending = async () => {
    const [rows] = await pool.execute(
        `SELECT uuid FROM qr_orders
          WHERE status = ? AND created_at < NOW() - INTERVAL ${PENDING_TTL_MINUTES} MINUTE`,
        [STATUS.PENDING]
    );
    for (const { uuid } of rows) {
        // eslint-disable-next-line no-await-in-loop
        const [result] = await pool.execute(
            'UPDATE qr_orders SET status = ?, reason = ?, resolved_at = NOW() WHERE uuid = ? AND status = ?',
            [STATUS.EXPIRED, 'Restoran sifarişi vaxtında qəbul etmədi', uuid, STATUS.PENDING]
        );
        // eslint-disable-next-line no-await-in-loop
        if (result.affectedRows) notifyGuest(await findOrder(uuid));
    }
};

const getOrderForGuest = async (orderUuid) => {
    const row = await findOrder(String(orderUuid || '').toLowerCase());
    return row ? toPublicOrder(row) : null;
};

module.exports = {
    STATUS,
    QrOrderError,
    attachNamespaces,
    restaurantRoom,
    masterRoom,
    orderRoom,
    describeTable,
    describeRestaurant,
    listFreeTables,
    createOrder,
    cancelOrder,
    flushPending,
    applyPosStatus,
    expirePending,
    getOrderForGuest,
};
