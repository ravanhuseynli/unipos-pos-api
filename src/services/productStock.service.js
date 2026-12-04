const { pool } = require('../config/database');

/**
 * QALIĞI BİTMİŞ MƏHSULLAR — QR menyu və planşet menyusu üçün (R6).
 *
 * Məhsulda admin paneldə «Qalıq bitəndə blokla» (`products.block_when_out_of_stock = 1`) açıqdırsa və
 * anbarda qalıq bitibsə, məhsul `GET /pos/menu`-da göstərilmir və QR sifarişində qəbul olunmur.
 * Qalıq gələndə məhsul özü qayıdır — heç bir açar yazılmır (əl ilə qoyulan `is_hidden_qr`-a toxunulmur).
 *
 * Hesab admin backend-in `PosAvailabilityController`-i ilə EYNİDİR (POS-da bloklanan məhsul QR-da da
 * gizlənsin, POS-da açılan QR-da da görünsün). Orada dəyişiklik olsa, burada da dəyişdirin:
 *   • anbarlar — `InventoryService.getWarehousesForSaleDeduction`: profilin aktiv anbarları, satış anbarı
 *     (`warehouse_type = 'sales'`) üçün həm də `sales_active`; NULL = açıq; qalıq bunlar üzrə cəmlənir;
 *   • bir ədəd üçün lazım olan mallar — `resolveBOMToInventoryItems(productId, 1)`: `quantity_net > 0`
 *     olanda `net × (1 + itki%)`, əks halda `quantity_per_unit`; iç-içə məhsul (item_type = 'product')
 *     açılır; kart boşdursa məhsula bağlı hazır məhsul / yarımfabrikat malı (1 ədəd);
 *   • neçə ədəd mümkündür — ən dar mal: min(qalıq / lazım olan); `free_count = 1` → 3 onluq, əks halda
 *     tam ədəd, hər ikisi AŞAĞI; ≤ 0 → bitib;
 *   • kartı və hazır məhsul malı olmayan məhsul qiymətləndirilmir — göstərilir (səhv məlumatla gizlətməkdənsə);
 *   • taymerli xidmət (`product_type = 'timer'`) qalıqla yoxlanmır.
 *
 * Yalnız oxuyur. Xəta olsa çağıran tərəf menyunu gizlətməsiz göstərməlidir.
 */

const FALLBACK_KINDS = ['finished_goods', 'semi-finished', 'semi_finished'];

const isOn = (v) => v === null || v === undefined || Number(v) === 1;

/** Satışın çıxa biləcəyi anbarlar (admin `warehouseEligibleForSaleDeduction`) */
const saleWarehouseIds = async (profileId) => {
    const [rows] = await pool.query(
        'SELECT id, is_active, sales_active, warehouse_type FROM warehouses WHERE profile_id = ?',
        [profileId]
    );
    return rows
        .filter((w) => isOn(w.is_active) && (w.warehouse_type !== 'sales' || isOn(w.sales_active)))
        .map((w) => Number(w.id));
};

/**
 * Məhsulların texniki kartlarını (iç-içə olanlar da) bir neçə sorğu ilə yükləyir.
 * @returns {Promise<{ bomByProduct: Map<number, object[]>, fallbackByProduct: Map<number, number> }>}
 */
const loadRecipes = async (productIds) => {
    const bomByProduct = new Map();
    let frontier = [...new Set(productIds)];
    while (frontier.length) {
        const [rows] = await pool.query(
            `SELECT id, product_id, item_type, inventory_item_id, product_id_ref, quantity_per_unit, quantity_net, loss_percent
               FROM product_bom WHERE product_id IN (?) ORDER BY id`,
            [frontier]
        );
        for (const id of frontier) bomByProduct.set(id, []);
        const next = new Set();
        for (const r of rows) {
            bomByProduct.get(Number(r.product_id)).push(r);
            const ref = Number(r.product_id_ref);
            if (r.item_type === 'product' && ref && !bomByProduct.has(ref)) next.add(ref);
        }
        frontier = [...next];
    }

    // Kart boşdursa — məhsula bağlı hazır məhsul / yarımfabrikat malı (admin: findOne, ilk sətir)
    const fallbackByProduct = new Map();
    const allIds = [...bomByProduct.keys()];
    if (allIds.length) {
        const [inv] = await pool.query(
            `SELECT id, product_id FROM inventory_items
              WHERE product_id IN (?) AND item_kind IN (?) ORDER BY id`,
            [allIds, FALLBACK_KINDS]
        );
        for (const r of inv) {
            const pid = Number(r.product_id);
            if (!fallbackByProduct.has(pid)) fallbackByProduct.set(pid, Number(r.id));
        }
    }
    return { bomByProduct, fallbackByProduct };
};

/** Bir ədəd üçün lazım olan mallar — admin `resolveBOMToInventoryItems` ilə eyni qayda */
const resolveUnit = (productId, quantity, recipes, visited) => {
    if (visited.has(productId)) return [];
    visited.add(productId);
    const result = [];
    for (const row of recipes.bomByProduct.get(productId) || []) {
        let perUnit = row.quantity_per_unit != null ? Number(row.quantity_per_unit) : 1;
        if (row.quantity_net != null && Number(row.quantity_net) > 0) {
            perUnit = Number(row.quantity_net) * (1 + (Number(row.loss_percent) || 0) / 100);
        }
        const qty = perUnit * quantity;
        if (row.item_type === 'inventory_item' && row.inventory_item_id) {
            result.push({ inventory_item_id: Number(row.inventory_item_id), quantity: qty });
        } else if (row.item_type === 'product' && row.product_id_ref) {
            result.push(...resolveUnit(Number(row.product_id_ref), qty, recipes, visited));
        }
    }
    if (result.length === 0 && recipes.fallbackByProduct.has(productId)) {
        result.push({ inventory_item_id: recipes.fallbackByProduct.get(productId), quantity });
    }
    return result;
};

/**
 * Restoranın qalığı bitmiş (gizlədilməli) məhsulları.
 * @param {number} profileId
 * @param {{ productIds?: number[] }} [opts] — yalnız bu məhsullar yoxlanılsın (sifariş)
 * @returns {Promise<Set<number>>}
 */
const outOfStockProductIds = async (profileId, { productIds } = {}) => {
    const out = new Set();
    const ids = productIds ? [...new Set(productIds.map(Number).filter((n) => n > 0))] : null;
    if (ids && ids.length === 0) return out;

    const [products] = await pool.query(
        `SELECT id, product_type, free_count FROM products
          WHERE profile_id = ? AND block_when_out_of_stock = 1${ids ? ' AND id IN (?)' : ''}`,
        ids ? [profileId, ids] : [profileId]
    );
    const candidates = products.filter((p) => p.product_type !== 'timer');
    if (!candidates.length) return out;

    const recipes = await loadRecipes(candidates.map((p) => Number(p.id)));
    const needByProduct = new Map();
    const itemIds = new Set();
    for (const p of candidates) {
        const perUnit = new Map();
        for (const line of resolveUnit(Number(p.id), 1, recipes, new Set())) {
            if (!line.inventory_item_id || !(line.quantity > 0)) continue;
            perUnit.set(line.inventory_item_id, (perUnit.get(line.inventory_item_id) || 0) + line.quantity);
            itemIds.add(line.inventory_item_id);
        }
        needByProduct.set(Number(p.id), perUnit);
    }
    if (!itemIds.size) return out;

    const whIds = await saleWarehouseIds(profileId);
    const have = new Map();
    if (whIds.length) {
        const [stock] = await pool.query(
            `SELECT inventory_item_id, SUM(quantity) AS qty FROM stock
              WHERE warehouse_id IN (?) AND inventory_item_id IN (?) GROUP BY inventory_item_id`,
            [whIds, [...itemIds]]
        );
        for (const r of stock) have.set(Number(r.inventory_item_id), Number(r.qty) || 0);
    }

    for (const p of candidates) {
        const perUnit = needByProduct.get(Number(p.id));
        if (!perUnit || perUnit.size === 0) continue; // qiymətləndirilmir — göstərilir
        let available = Infinity;
        for (const [itemId, per] of perUnit) {
            const canMake = (have.get(itemId) || 0) / per;
            if (canMake < available) available = canMake;
        }
        const raw = Number.isFinite(available) ? Math.max(0, available) : 0;
        const qty = Number(p.free_count) === 1 ? Math.floor(raw * 1000) / 1000 : Math.floor(raw);
        if (qty <= 0) out.add(Number(p.id));
    }
    return out;
};

module.exports = { outOfStockProductIds };
