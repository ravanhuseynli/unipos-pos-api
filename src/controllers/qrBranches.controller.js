const { pool } = require('../config/database');
const { toImageValue } = require('./pos.controller');

/**
 * Master QR — restoran şəbəkəsinin bütün filiallarının menyusu bir QR-dan.
 * QR front `qr.unipos.tech/filiallar/<username>` səhifəsi bu siyahını göstərir, qonaq filialı seçib
 * həmin filialın adi menyusuna (`/<filial username>`) keçir. Admin «QR menyu › QR kodlar» bu linki çap edir.
 *
 * Şəbəkə admin backend-dəki kimidir (`services/branchScope.js` → fullNetworkProfileIds):
 * ana restoran (`parent_id` boş) + `parent_id = ana` olan bütün filiallar. Linkdə şəbəkənin istənilən
 * üzvünün username-i ola bilər — nəticə eynidir. Filial sinxronu (`is_branch_sync`) burada rol oynamır:
 * o, menyu datasının köçürülməsinə aiddir, qonağın hansı menyuları görə biləcəyinə yox.
 *
 * Filialı siyahıdan YALNIZ `profiles.is_qr_network_visible = 0` gizlədir — admin panel idarə edir
 * (istifadəçinin qərarı: kod öz gizlətmə şərtini yazmır). `is_warehouse` anbar MODULU bayrağıdır, ona baxılmır.
 * Menyusu bağlı filiallar (is_menu / is_menu_block / ödəniş) qaytarılır: QR front onları «müvəqqəti bağlıdır» kimi
 * göstərir, ödəniş qaydası (Bakı günü) orada `lib/api.js`-dəki isPaymentDue ilə eynidir.
 */

/** base64 loqo siyahını şişirtməsin — böyük data URI atılır (QR front baş hərfi göstərir) */
const MAX_INLINE_LOGO = 200 * 1024;

function logoValue(v) {
    if (!v || !String(v).trim()) return null;
    const s = String(v).trim();
    if (s.startsWith('data:')) return s.length <= MAX_INLINE_LOGO ? s : null;
    return toImageValue(s, null);
}

/** Fon şəkli yalnız fayl / URL olanda — base64 fonlar meqabaytlarla ola bilər */
function backgroundValue(v) {
    if (!v || !String(v).trim()) return null;
    const s = String(v).trim();
    if (s.startsWith('data:')) return null;
    return toImageValue(s, null);
}

/**
 * @desc    Şəbəkənin filialları (master QR)
 * @route   GET /api/qr-branches/:username   (rəqəmli id və ana profilin `qr_network_slug`-u da qəbul olunur)
 * Cavab: { ok, network: { id, username, name, logo, theme, menu_style }, branches: [...] }
 * Profil yoxdursa → 404 { ok:false }.
 */
const getQrBranches = async (req, res) => {
    try {
        const key = String(req.params.username || '').trim();
        if (!key) return res.status(400).json({ ok: false, message: 'username tələb olunur' });

        const byId = /^\d+$/.test(key);
        // Əvvəl admin «Linkin sonu» (qr_network_slug, ana profildə), sonra username / id. Slug yazılanda admin
        // onun mövcud username ilə üst-üstə düşməsinə icazə vermir — username linkləri pozulmur. Slug-un üstün
        // olması isə sonradan eyni username-li restoran yaradılsa çap olunmuş master QR-ı qoruyur.
        let base = null;
        if (!byId) {
            const [bySlug] = await pool.execute('SELECT id, parent_id FROM profiles WHERE qr_network_slug = ? LIMIT 1', [key]);
            base = bySlug[0];
        }
        if (!base) {
            const [found] = await pool.execute(
                `SELECT id, parent_id FROM profiles WHERE ${byId ? 'id' : 'username'} = ? LIMIT 1`,
                [byId ? Number(key) : key]
            );
            base = found[0];
        }
        if (!base) return res.status(404).json({ ok: false });

        const rootId = Number(base.parent_id) > 0 ? Number(base.parent_id) : Number(base.id);
        const [rows] = await pool.execute(
            `SELECT id, parent_id, username, restaurant_name, logo, background_img, address, phone,
                    open_hours, is_menu, is_menu_block, next_payment_date, is_hotel_mode, is_qr_network_visible,
                    theme, menu_style, qr_network_title
               FROM profiles
              WHERE id = ? OR parent_id = ?`,
            [rootId, rootId]
        );

        // Ana restoran şəbəkənin «brendi»dir: səhifənin başlığı, loqosu və teması ondan götürülür.
        // parent_id səhv / silinmiş profilə baxırsa — linkdəki profilin özü.
        const root = rows.find((r) => Number(r.id) === rootId) || rows.find((r) => Number(r.id) === Number(base.id));

        const branches = rows
            .filter((r) => Number(r.is_qr_network_visible ?? 1) !== 0 && String(r.username || '').trim())
            .map((r) => ({
                id: r.id,
                username: String(r.username).trim(),
                name: r.restaurant_name || String(r.username).trim(),
                is_main: Number(r.id) === rootId,
                logo: logoValue(r.logo),
                background_img: backgroundValue(r.background_img),
                address: r.address || null,
                phone: r.phone || null,
                open_hours: r.open_hours || null,
                is_menu: r.is_menu,
                is_menu_block: r.is_menu_block,
                next_payment_date: r.next_payment_date,
                is_hotel_mode: r.is_hotel_mode,
            }))
            // Ana restoran birinci, qalanı ada görə (admin paneldəki filial siyahısı kimi)
            .sort((a, b) => (b.is_main - a.is_main) || a.name.localeCompare(b.name, 'az'));

        res.json({
            ok: true,
            network: root
                ? {
                    id: root.id,
                    username: String(root.username || '').trim(),
                    // Admin «Siyahının başlığı» (qr_network_title) → yoxdursa ana profilin adı
                    name: String(root.qr_network_title || '').trim() || root.restaurant_name || null,
                    logo: logoValue(root.logo),
                    theme: root.theme || null,
                    menu_style: root.menu_style || null,
                }
                : null,
            branches,
        });
    } catch (error) {
        console.error('GetQrBranches error:', error);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
};

module.exports = { getQrBranches };
