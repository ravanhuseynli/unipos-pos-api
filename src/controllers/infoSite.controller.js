const { pool } = require('../config/database');
const { tr, image, queryOrEmpty } = require('./hotel.controller');

/**
 * Məlumat saytı (info site) — QR menyu əvəzinə çoxsəhifəli sayt açılan profillər (ilki Büzeyir mağaraları).
 * Mətnlər QR front-un kodundadır; burada yalnız slotlara bölünmüş şəkil / videolar qaytarılır.
 * Yazan admin backend-dir (`qr_info_site_media`, «QR menyu › Məlumat saytı»), cədvəli də o yaradır —
 * DDL arayış üçün `sql/qr_info_site_media.sql`. Cədvəl yoxdursa boş media qaytarılır, xəta yox.
 * Müqavilə: QR front repo `docs/INFO_SITE.md` §1, §2, §4.
 */

/** Üç yerdə eyni olmalıdır: QR front `lib/infoSite/index.js`, admin backend, admin front */
const INFO_SITE_USERNAMES = ['buzeyir'];

/**
 * @desc    Məlumat saytının mediası — `media[slot] = [...]`
 * @route   GET /api/info-site/:username   (rəqəmli id də qəbul olunur)
 * Profil yoxdursa və ya INFO_SITE_USERNAMES-də deyilsə → 404 { ok:false }.
 */
const getInfoSite = async (req, res) => {
    try {
        const key = String(req.params.username || '').trim();
        if (!key) return res.status(400).json({ ok: false, message: 'username tələb olunur' });

        const byId = /^\d+$/.test(key);
        const [profiles] = await pool.execute(
            `SELECT id, username FROM profiles WHERE ${byId ? 'id' : 'username'} = ? LIMIT 1`,
            [byId ? Number(key) : key]
        );
        const profile = profiles[0];
        if (!profile || !INFO_SITE_USERNAMES.includes(String(profile.username || '').trim().toLowerCase())) {
            return res.status(404).json({ ok: false });
        }

        const rows = await queryOrEmpty(
            `SELECT id, slot, type, file, poster, title_az, title_en, title_ru, duration
               FROM qr_info_site_media
              WHERE profile_id = ? AND is_active = 1
              ORDER BY slot, sort_order, id`,
            [profile.id]
        );

        const media = {};
        for (const r of rows) {
            const url = image(r.file);
            if (!url) continue;
            const duration = r.duration === null || r.duration === undefined ? null : Number(r.duration);
            (media[r.slot] = media[r.slot] || []).push({
                id: r.id,
                type: r.type === 'video' ? 'video' : 'image',
                url,
                poster: image(r.poster),
                title: tr(r, 'title'),
                duration: Number.isFinite(duration) ? duration : null,
            });
        }

        res.json({ ok: true, media });
    } catch (error) {
        console.error('GetInfoSite error:', error);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
};

module.exports = { getInfoSite, INFO_SITE_USERNAMES };
