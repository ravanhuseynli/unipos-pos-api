const { pool } = require('../config/database');

/**
 * Kassa bərpası — master sıradan çıxanda yeni master admin-ə sinxron olmuş çekləri
 * (açıq masalar və/və ya tarix aralığı) öz lokal bazasına yazır.
 *
 * Tarixlər bazada UTC-dir (admin backend Sequelize defolt `+00:00` ilə yazır), mysql2 isə
 * DATETIME-ı serverin lokal saatı kimi oxuyur — ona görə müqayisə UTC sətri ilə aparılır
 * və oxunan tarixlər UTC-yə qaytarılır (server saat qurşağından asılı olmasın).
 */

const PAGE_SIZE = 100;
const MAX_RANGE_MS = 93 * 24 * 60 * 60 * 1000;

const parseDate = (value) => {
    if (!value) return null;
    const d = new Date(String(value));
    return Number.isNaN(d.getTime()) ? null : d;
};

const toUtcSql = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

const asUtc = (row) => {
    const out = { ...row };
    Object.keys(out).forEach((k) => {
        const v = out[k];
        if (v instanceof Date && !Number.isNaN(v.getTime())) {
            out[k] = new Date(Date.UTC(
                v.getFullYear(), v.getMonth(), v.getDate(),
                v.getHours(), v.getMinutes(), v.getSeconds(), v.getMilliseconds()
            )).toISOString();
        }
    });
    return out;
};

const groupBy = (rows, key) => {
    const map = new Map();
    rows.forEach((row) => {
        const k = String(row[key]);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(row);
    });
    return map;
};

const placeholders = (list) => list.map(() => '?').join(',');

/**
 * Restoran kimliyi: sessiya nişanı varsa ondan, yoxsa `x-pos-username` / `x-pos-password`.
 * compat rejimində tokensiz sorğu da posAuth-dan keçir — bütün çek tarixçəsi qaytarıldığı
 * üçün burada kimlik mütləq yoxlanılır.
 */
const resolveProfileId = async (req) => {
    if (req.terminal?.profileId) return req.terminal.profileId;
    const username = req.headers['x-pos-username'];
    const password = req.headers['x-pos-password'];
    if (!username || !password) return null;
    const [rows] = await pool.execute(
        'SELECT id, password FROM profiles WHERE username = ? LIMIT 1',
        [String(username)]
    );
    if (!rows.length || String(rows[0].password) !== String(password)) return null;
    return Number(rows[0].id);
};

/**
 * @desc    Bərpa üçün çeklər (sətirlər, modifikatorlar, ödənişlər, loglar ilə), səhifə-səhifə
 * @route   GET /api/pos/restore/orders?open=1&closed=1&deleted=1&from=ISO&to=ISO&after_id=0
 *
 * `closed` / `deleted` göndərilməyibsə (ilk versiyanın klienti) aralıqdakı bütün çeklər qaytarılır.
 * Silinmiş çek: `deleted_at` dolu və ya `status = 3` (POS silinəndə hər ikisini yazır, köhnə sətirlərdə biri ola bilər).
 */
const getRestoreOrders = async (req, res) => {
    try {
        const profileId = await resolveProfileId(req);
        if (!profileId) {
            return res.status(401).json({ success: false, error: 'invalid_credentials' });
        }
        const wanted = Number(req.query.profile_id);
        if (wanted && wanted !== profileId) {
            return res.status(403).json({ success: false, error: 'profile_mismatch' });
        }

        const includeOpen = String(req.query.open ?? '1') !== '0';
        const legacyRange = req.query.closed === undefined && req.query.deleted === undefined;
        const includeClosed = legacyRange || String(req.query.closed) === '1';
        const includeDeleted = legacyRange || String(req.query.deleted) === '1';
        const from = parseDate(req.query.from);
        const to = parseDate(req.query.to);
        if ((from && !to) || (!from && to) || (from && to && from >= to)) {
            return res.status(400).json({ success: false, error: 'invalid_range' });
        }
        if (from && to && to - from > MAX_RANGE_MS) {
            return res.status(400).json({ success: false, error: 'Tarix aralığı 3 aydan çox ola bilməz' });
        }
        if ((includeClosed || includeDeleted) && !legacyRange && !from) {
            return res.status(400).json({ success: false, error: 'invalid_range' });
        }
        if (!includeOpen && !from) {
            return res.status(400).json({ success: false, error: 'nothing_selected' });
        }

        const scopes = [];
        const params = [profileId, Number(req.query.after_id) || 0];
        if (includeOpen) scopes.push('(o.status = 1 AND o.deleted_at IS NULL)');
        if (from && (includeClosed || includeDeleted)) {
            const isDeleted = '(o.deleted_at IS NOT NULL OR o.status = 3)';
            const kinds = [];
            if (includeClosed) kinds.push(`(NOT ${isDeleted} AND o.status <> 1)`);
            if (includeDeleted) kinds.push(isDeleted);
            scopes.push(`(o.start_date >= ? AND o.start_date < ? AND (${kinds.join(' OR ')}))`);
            params.push(toUtcSql(from), toUtcSql(to));
        }
        if (!scopes.length) {
            return res.status(400).json({ success: false, error: 'nothing_selected' });
        }

        const [orders] = await pool.query(
            `SELECT o.* FROM orders o
             WHERE o.profile_id = ? AND o.id > ? AND (${scopes.join(' OR ')})
             ORDER BY o.id ASC LIMIT ${PAGE_SIZE}`,
            params
        );

        if (!orders.length) {
            return res.json({ success: true, data: [], next_after_id: null });
        }

        const uuids = orders.map((o) => o.uuid);
        const inUuids = placeholders(uuids);
        const [[items], [payments], [logs]] = await Promise.all([
            pool.query(`SELECT * FROM orders_items WHERE order_id IN (${inUuids})`, uuids),
            pool.query(`SELECT * FROM order_payments WHERE order_id IN (${inUuids})`, uuids),
            pool.query(`SELECT * FROM order_logs WHERE order_id IN (${inUuids})`, uuids),
        ]);

        const itemIds = items.map((i) => i.id);
        const [modifiers] = itemIds.length
            ? await pool.query(
                `SELECT order_item_id, modifier_item_id, modifier_name, price, qty
                 FROM orders_items_modifiers WHERE order_item_id IN (${placeholders(itemIds)})`,
                itemIds
            )
            : [[]];

        const modsByItem = groupBy(modifiers, 'order_item_id');
        const itemsByOrder = groupBy(
            items.map((i) => ({ ...asUtc(i), modifiers: modsByItem.get(String(i.id)) || [] })),
            'order_id'
        );
        const paymentsByOrder = groupBy(payments.map(asUtc), 'order_id');
        const logsByOrder = groupBy(logs.map(asUtc), 'order_id');

        const data = orders.map((o) => ({
            ...asUtc(o),
            items: itemsByOrder.get(String(o.uuid)) || [],
            payments: paymentsByOrder.get(String(o.uuid)) || [],
            logs: logsByOrder.get(String(o.uuid)) || [],
        }));

        res.json({
            success: true,
            data,
            next_after_id: orders.length === PAGE_SIZE ? orders[orders.length - 1].id : null,
        });
    } catch (error) {
        console.error('GetRestoreOrders error:', error);
        res.status(500).json({ success: false, error: 'Server error' });
    }
};

module.exports = { getRestoreOrders };
