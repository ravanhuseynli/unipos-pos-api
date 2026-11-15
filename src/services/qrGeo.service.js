/**
 * QR sifarişində radius yoxlaması — qonaq restoranın yanındadırmı.
 *
 * Restoranın yeri ayrıca saxlanmır: admin paneldə daxil edilən Google Maps
 * linklərindən götürülür (`profiles.google_maps_url` — paylaşım linki,
 * `profiles.google_map_link` — xəritə embed-i, bəzən bütöv `<iframe>` kodu).
 * Qısa linklər (`maps.app.goo.gl/...`) yönləndirmə izlənərək açılır.
 *
 * Ayarlar (superadmin › QR Sifariş):
 *   qr_order_radius        — metr; 0 = yoxlama yoxdur
 *   is_qr_radius_tableless — ümumi (masasız) QR-dan sifarişdə yoxla
 *   is_qr_radius_table     — masa QR-ından sifarişdə yoxla
 *
 * Linkdən koordinat çıxmırsa yoxlama İŞLƏMİR (sifariş buraxılır, log yazılır):
 * səhv link bütün QR sifarişlərini bağlamamalıdır.
 */

const OK_TTL_MS = 6 * 60 * 60 * 1000;
const FAIL_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4000;
const MAX_REDIRECTS = 5;
// Telefonun bina içində GPS xətası — dəqiqlik pis olanda qonaq səhvən "uzaq" sayılmasın,
// amma 1 km dəqiqlikli yer "restorandadır" da sayılmasın
const MAX_ACCURACY_BONUS_M = 100;

const cache = new Map(); // link açarı → { coords|null, at }

const validCoords = (lat, lng) =>
    Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(lat === 0 && lng === 0);

/**
 * Google Maps linkindən / embed kodundan koordinat. Üstünlük sırası:
 * yer nişanı (`!3d<lat>!4d<lng>`) → embed mərkəzi (`!2d<lng>!3d<lat>`) →
 * `?q=` / `ll=` / `query=` → görüntünün mərkəzi (`@lat,lng`).
 */
const parseCoords = (raw) => {
    let text = String(raw || '');
    if (!text) return null;
    try {
        text = decodeURIComponent(text);
    } catch {
        // yarımçıq kodlaşdırma — olduğu kimi
    }
    const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
    const patterns = [
        { re: new RegExp(`!3d${num}!4d${num}`), lat: 1, lng: 2 },
        { re: new RegExp(`!2d${num}!3d${num}`), lat: 2, lng: 1 },
        { re: new RegExp(`[?&](?:q|query|ll|center|destination|daddr)=(?:loc:)?${num},\\s*\\+?${num}`), lat: 1, lng: 2 },
        { re: new RegExp(`@${num},${num}`), lat: 1, lng: 2 },
    ];
    for (const { re, lat, lng } of patterns) {
        const m = re.exec(text);
        if (m) {
            const coords = { lat: Number(m[lat]), lng: Number(m[lng]) };
            if (validCoords(coords.lat, coords.lng)) return coords;
        }
    }
    return null;
};

/** Yalnız Google xəritə ünvanlarına sorğu — linki restoran yazır, başqa yerə getməsin */
const isGoogleMapsHost = (hostname) => {
    const h = String(hostname || '').toLowerCase();
    return h === 'maps.app.goo.gl' || h === 'goo.gl'
        || /^(www\.|maps\.)?google\.[a-z.]{2,6}$/.test(h);
};

const extractUrls = (raw) => {
    const text = String(raw || '');
    return [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]);
};

/** Qısa linki yönləndirmələrlə açır, hər addımda koordinat axtarır */
const resolveShortLink = async (startUrl) => {
    let url = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            return null;
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        if (!isGoogleMapsHost(parsed.hostname)) return null;

        // eslint-disable-next-line no-await-in-loop
        const res = await fetch(parsed.toString(), {
            redirect: 'manual',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            headers: { 'User-Agent': 'Mozilla/5.0 (UniPOS QR)' },
        });
        const location = res.headers.get('location');
        if (location) {
            const next = new URL(location, parsed).toString();
            const coords = parseCoords(next);
            if (coords) return coords;
            url = next;
            continue;
        }
        if (res.ok) {
            // Son səhifə: koordinat bəzən yalnız HTML-dədir (meta / skript)
            // eslint-disable-next-line no-await-in-loop
            const body = (await res.text()).slice(0, 500000);
            return parseCoords(body);
        }
        return null;
    }
    return null;
};

const findCoords = async (profile) => {
    const sources = [profile?.google_maps_url, profile?.google_map_link].filter(Boolean);
    for (const src of sources) {
        const coords = parseCoords(src);
        if (coords) return coords;
    }
    for (const src of sources) {
        for (const url of extractUrls(src)) {
            try {
                // eslint-disable-next-line no-await-in-loop
                const coords = await resolveShortLink(url);
                if (coords) return coords;
            } catch {
                // şəbəkə / vaxt bitdi — növbəti link
            }
        }
    }
    return null;
};

/** Restoranın koordinatı (keşlənir: link dəyişəndə açar da dəyişir) */
const restaurantCoords = async (profile) => {
    const key = `${profile?.id}|${profile?.google_maps_url || ''}|${profile?.google_map_link || ''}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < (hit.coords ? OK_TTL_MS : FAIL_TTL_MS)) return hit.coords;

    const coords = await findCoords(profile);
    cache.set(key, { coords, at: Date.now() });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    if (!coords && (profile?.google_maps_url || profile?.google_map_link)) {
        console.warn(`QR radius: restoran #${profile?.id} Google Maps linkindən koordinat alınmadı`);
    }
    return coords;
};

/** İki nöqtə arası məsafə, metr (haversine) */
const distanceMeters = (a, b) => {
    const R = 6371000;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** Bu sifariş növü üçün radius (metr), yoxlama yoxdursa 0 */
const radiusFor = (profile, tableless) => {
    const meters = Number.parseInt(profile?.qr_order_radius, 10) || 0;
    if (meters <= 0) return 0;
    const flag = tableless ? profile?.is_qr_radius_tableless : profile?.is_qr_radius_table;
    return Number(flag) === 1 ? meters : 0;
};

/**
 * QR menyuya: yer tələb olunurmu. Koordinat alınmırsa `required: false` —
 * qonaqdan boş yerə yer icazəsi istənməsin.
 */
const describeLocationRule = async (profile, tableless) => {
    const radius = radiusFor(profile, tableless);
    if (!radius) return { required: false, radius: 0 };
    const coords = await restaurantCoords(profile);
    return coords ? { required: true, radius } : { required: false, radius: 0 };
};

/**
 * Sifarişdə yoxlama. Qaytarır:
 *   { ok: true, distance|null }                — yoxlama yoxdur və ya restorandadır
 *   { ok: false, code: 'location_required' }   — yer göndərilməyib
 *   { ok: false, code: 'too_far', distance }   — radiusdan kənardadır
 */
const checkLocation = async (profile, tableless, location) => {
    const radius = radiusFor(profile, tableless);
    if (!radius) return { ok: true, distance: null };
    const coords = await restaurantCoords(profile);
    if (!coords) return { ok: true, distance: null };

    const lat = Number(location?.lat);
    const lng = Number(location?.lng);
    if (!validCoords(lat, lng)) return { ok: false, code: 'location_required' };

    const accuracy = Math.max(0, Number(location?.accuracy) || 0);
    const distance = Math.round(distanceMeters(coords, { lat, lng }));
    const allowed = radius + Math.min(accuracy, MAX_ACCURACY_BONUS_M);
    return distance <= allowed
        ? { ok: true, distance, accuracy: Math.round(accuracy) }
        : { ok: false, code: 'too_far', distance };
};

/**
 * Çatdırılma zonası: qonaq çatdırılma nöqtəsini (telefonun yeri) göndəribsə restorana
 * məsafə hesablanır və `qr_delivery_radius`-la (metr, 0 — limitsiz) müqayisə olunur.
 * Nöqtə göndərilməyibsə (qonaq başqa ünvana sifariş verir) qəbul olunur — ünvanı kassa yoxlayır.
 * Restoranın koordinatı tapılmırsa da yoxlama işləmir.
 */
const checkDeliveryZone = async (profile, location) => {
    const lat = Number(location?.lat);
    const lng = Number(location?.lng);
    if (!validCoords(lat, lng)) return { ok: true, point: null, distance: null };
    const point = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };

    const coords = await restaurantCoords(profile);
    if (!coords) return { ok: true, point, distance: null };
    const distance = Math.round(distanceMeters(coords, point));
    const radius = Math.max(0, Number(profile?.qr_delivery_radius) || 0);
    if (!radius) return { ok: true, point, distance };
    const accuracy = Math.max(0, Number(location?.accuracy) || 0);
    return distance <= radius + Math.min(accuracy, MAX_ACCURACY_BONUS_M)
        ? { ok: true, point, distance }
        : { ok: false, code: 'outside_delivery_zone', distance };
};

module.exports = {
    checkDeliveryZone,
    parseCoords,
    distanceMeters,
    radiusFor,
    restaurantCoords,
    describeLocationRule,
    checkLocation,
};
