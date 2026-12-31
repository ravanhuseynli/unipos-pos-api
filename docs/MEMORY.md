# Layihə yaddaşı

Kodda / git-də görünməyən faktlar və səbəblər. Yeni fakt öyrənəndə bura əlavə edin, səhv çıxanı silin.

## Mühit və serverlər

- Bu API-nin ünvanları (hamısı eyni proses, eyni baza):
  - `https://pos-api.unipos.tech/api` — **POS login və REST sorğuları** (2026-10-30-dan; openresty/nginx arxasında)
  - `https://qrapi.unipos.tech` — QR menyu (qr.unipos.tech) və POS-un **QR sifariş socket-i** (`/pos`, websocket — yoxlanılıb)
  - `http://46.224.8.157:35627` — köhnə birbaşa IP ünvanı; POS-da artıq işlədilməməlidir (şəkil URL-ləri hələ buradadır)
- Nginx arxasında `.env`-də `TRUST_PROXY=1` olmalıdır, yoxsa rate limit bütün sorğuları nginx-in IP-si sayır.
- `api.unipos.tech` (və `46.224.8.157:8089`) — admin backend, repo `../uniposnewadmin/unipos-admin-yeni` (GitHub `jumshudsoltanov/unipos-new-admin`; **deploy və push branch-i `redesign/web-admin-v2`**; `origin/main` köhnədir, ortaq tarixçəsi yoxdur — ora push etməyin). `/api/sync`, məhsul yaratma, `pos-live` socket. **Bu API ilə eyni baza.**
  - Orada öz auth-u var: `backend/services/adminAuth.js` (`AUTH_ENFORCE=off|compat|strict`, panel nişanı 64 hex, `admin_sessions`), kirayəçi izolyasiyası `services/tenantGuard.js` + `utils/tenantModelMap.js`.
  - POS tokeni (`pst_`) orada `services/posSession.js` ilə yoxlanılır — qaydalar `src/services/terminalSession.service.js` ilə **eyni olmalıdır** (hash, fingerprint, 90 gün). Biri dəyişəndə o biri də.
  - Admin-in DB bağlantısı `backend/database/index.js`-də sabit yazılıb (env yox) — lokal test üçün harness `database/index.js`-i require.cache ilə əvəz edir.
  - `resolvePosProfile(...).viaCredentials` = "sorğu kassadandır" (şifrə **və ya** `pst_` nişanı) — kontrollerlər buna görə kassa formatı/qaydası seçir (`POST /pos/purchases` yalnız kassaya, `TableController`). Yeni kassa endpointi yazanda `viaCredentials`-a güvənin, `username` varlığına yox.
  - Kassanın şifrə ilə çağırdığı yollar: `services/posCredentials.js` (`/tables`, `/table-layouts`, `/pos/expenses`, `/pos/stock`, `/pos/purchases` …).
- `46.224.8.157:8089` = `api.unipos.tech`-in **eyni prosesi** (HTTP; `/api/health` uptime eyni). POS bunu yalnız `SalesShiftController` və `OrderingController`-də (ikiqat göndərmə) işlədir — tarixi qalıq. `api.unipos.tech` TLS 1.2/1.3, etibarlı sertifikat (2026-10-31).
- POS-da `backend/app.js:26` qlobal `rejectUnauthorized: false` (+ SyncService, MaxCheckService) — sertifikat yoxlanılmır, MITM ilə token oğurlana bilər. POS sənədində 9.2.
- Lokal `.env` `localhost:3306/beta_unipos`-a baxır (MySQL servisi adətən sönülüdür).

## POS (klient) faktları — POS-ReDesing

- **UniPOS-Lite istifadə olunmur** (istifadəçi, 2026-10-31) — yeganə POS `../POS-ReDesing/POS-ReDesing/electron`-dur. Sənədlərdə və endpoint dəyişikliklərində Lite-ı nəzərə almayın.
- POS hər açılışda yaddaşdakı məlumatlarla `authPos` → lokal backend `/login` → bu API `/terminal/login` edir. Yəni hər açılış = yeni login → **rotasiya** lazımdır (köhnə token `Authorization`-da gəlir, eyni terminaldırsa bağlanır).
- Slave kassanın frontendi master-in backend-inə (`http://<masterIp>:55667/api`) qoşulur; slave login-i master-in `LoginController`-i vasitəsilə bu API-yə slave-in öz credentials-ı ilə gedir.
- Master-slave rejimində bulud sorğularını master-in backend-i edir. Tək kassa həmişə master-dir.
- `LoginController.js:45`-dəki hardcoded JWT heç yerdə istifadə olunmurdu — `feat/pos-session-auth`-da silindi.
- POS reposu: `unipostech/POS-ReDesing` (GitHub), aktiv developer `jusmhudsoltanov`; bizim iş `feat/pos-session-auth` branch-ində (izah: o reponun `docs/SESSION_AUTH.md`). Electron 22 → Node 16. Backend asılılıqları repoda quraşdırılmayıb — test üçün scratchpad-a quraşdırılıb `NODE_PATH` ilə işlədilir; POS DB `UNIPOS_DB_*` env ilə dəyişdirilir.
- POS-u bu kompüterdə işlətmək: sistem MariaDB (`sudo systemctl start mariadb`), baza `unipos-new`, istifadəçi `unipos` (şifrə POS kodundakı defolt); `cd ../POS-ReDesing/POS-ReDesing && UNIPOS_DB_USER=unipos npm start`. Backend logları terminala yox `~/.config/unipos-desktop-app/logs/main.log`-a yazılır — POS-un log siyasəti (`shared/consoleControl.js`) backend-də log/info/**warn**-ı susdurur, fayla yalnız `console.error` düşür (`[warn] [BACKEND]` kimi görünür); hamısını görmək üçün `UNIPOS_DEBUG=1`. Nişan diaqnostikası: `UNIPOS_AUTH_DEBUG=1`. Superadmin terminal kilidi: terminal başqa cihazda açıqdırsa login `terminal_locked` (409) verir.
- POS lokal API (55667): `services/localAuth.js` — localhost etibarlı, LAN klienti master-in `/login`-indən `local_session_token` (`lpt_`) alır; rejim `POS_LOCAL_AUTH_MODE` / `app_settings.local_auth_mode` (compat defolt). Mobil tətbiq `http://mobile.unipos.tech` front build-ini açır — strict-dən əvvəl o da yenidən deploy olunmalıdır.
- POS bulud nişanı: `backend/services/cloud.js` (backend, `app_settings.pos_cloud_session`, yalnız localhost login-də saxlanılır) və `front/src/utils/cloudAuth.js` (`authResult.data.session_token`). Nişan yalnız pos-api / qrapi / api.unipos.tech-ə gedir.
- POS-da `exec` + istifadəçi dəyəri: `PrintersController` düzəldildi; `server/main.js`-dəki `exec`-lər yalnız Electron IPC-dən (LAN-dan yox) çağırılır.
- POS-un istifadə etdiyi endpoint-lərin siyahısı: `docs/POS_SESSION_AUTH.md` → addım 5.
- Bu API-nin `/orders/*`, `/pos/terminals`, `/terminal/me` endpoint-lərini heç bir məlum klient çağırmır.

## QR menyu (unipos-qr-next) faktları

- İstifadə etdiyi endpoint-lər: `GET /pos/menu/:username`, `GET /modifiers/:profileId`, `/qr-orders/*`, `/qr-auth/*`. Planşet tətbiqi də `/pos/menu`. Köhnə "Unipos QR menu" `/pos/reviews` istifadə edir.

## Otel QR portalı (2026-11-03)

- `hotel_portal_*` cədvəllərini admin backend yaradır və yazır (`ensureHotelPortalSchema`), bu API yalnız oxuyur. Ad toqquşması yoxlanılıb (superadmin, admin, bu API). `hotel_portal_sections/items` artıq işlədilmir — portal menyunun özüdür (`general_categories` → `categories` → `products`).
- Menyu cavabındakı könüllü sütunlar (`name_en`, `qr_*`, `general_categories.img_file`) `config/menuColumns.js` ilə yalnız mövcud olduqda seçilir — test: sütunlar silinəndə menyu yenə 200 qaytarır, sahə null.
- `general_categories.img` köhnə base64-dür — QR cavabına QOYULMUR (yalnız `img_file` URL), menyu cavabı şişməsin.
- `hotel.controller.js` şəkil URL-ləri üçün `pos.controller.js`-in `toImageValue`-unu işlədir (export olundu).
- Lokal test (müvəqqəti MariaDB): otel deyil → 404, deaktiv bölmə/sətir və deaktiv valideynin uşağı gizlənir, cədvəl yoxdursa boş məzmun.

## POS sessiya mexanizmi — tələlər

- Cədvəlin adı **`pos_auth_sessions`**-dır. `terminal_sessions` adı eyni bazada **superadmin-ə** məxsusdur (terminal onlayn statusu: `socket_id`, `online`, `last_seen_at`...). İlk deploy-da (2026-10-31) ad toqquşdu: `ensureTable` cədvəl var deyə yaratmadı, sorğular `Unknown column 'token_hash'` verdi, login `session_token: null` qaytardı. Superadmin məlumatına toxunulmadı (sütunlar olmadığı üçün bütün sorğular icradan əvvəl xəta verdi). Yeni cədvəl adı seçəndə bütün layihələrdə (`../unipos-new-superadmin`, admin backend) grep edin.
- **POS hər 5 dəqiqədə login edir** (front `backgroundBlockCheck` → `authPos` → lokal `/login` → bu API `/terminal/login`), yalnız açılışda yox. Ona görə token yalnız `want_session: true` və ya köhnə token (`Authorization`) göndərənə verilir — əks halda köhnə POS-lar terminal başına gündə ~288 boş sessiya yaradırdı (2026-10-31 production-da görüldü).
- Yoxlama nəticəsi 60 san keşdə qalır → şifrə dəyişikliyi / deaktivasiya ən gec 60 san sonra təsir edir.
- Şifrə dəyişikliyini aşkar etmək: `password_fingerprint = sha256(token_hash:terminal_password)` — gizli açar lazım deyil, açar rotasiyası hamını çıxarmaz.
- `last_used_at` ən çox saatda bir yenilənir (yazma yükü).
- Socket qoşulduqdan sonra token ləğv olunsa bağlantı qopmur, növbəti qoşulmada rədd olunur.
- Login limiti açarı `IP|restoran` — nginx arxasında bir restoranın səhvləri digərlərini bloklamasın. `POST /pos/profile` uğursuzluqda 200 qaytarır → `res.locals.loginFailed = true` ilə sayılır.
- `router.param('profileId', checkProfileParam)` — profileId həm rəqəm (id), həm username ola bilər (`/pos/categories/:profileId` və s.).
- `express-rate-limit` 7.5.1.

## Vahid müştəri hesabı (2026-11-07, R3)

- Kod: `src/services/customerAccount.service.js`; controller-də köhnə handler-lər `legacy*` adı ilə qalır (sxem yoxdursa).
- `customer_accounts` (admin, `utf8mb4_general_ci`) və `qr_users` (`utf8mb4_unicode_ci`) collation-ları fərqlidir — iki cədvəlin
  mətn sütunlarını SQL-də `=` ilə müqayisə etmək `Illegal mix of collations` verir. Müqayisə JS-də (heş) və ya id ilə JOIN.
- `normalizePhone` admin `utils/phone.js`-in hərfi nüsxəsidir. 9 rəqəmli istənilən nömrəyə «994» artırır (xarici 9 rəqəmli
  E.164 nömrə, məs. Farer, səhv normallaşır) — admin də eynisini edir, ona görə nüsxə dəyişdirilmir; güzgü `nomre`-si
  normallaşdırılmış formada müqayisə olunur.
- Admin `utils/password.verifyPassword` heş bcrypt deyilsə DÜZ MƏTN müqayisəsinə düşür — köçürmədə bcrypt olmayan
  `qr_users.sifre` hesaba köçürülmür (istifadəsiz təsadüfi heş; şifrə bərpa ilə qoyulur).
- Kassanın (şifrəsiz) `customers` sətrinə veb şifrəsini yalnız nömrəsi təsdiqlənmiş hesab qoyur — köhnə QR hesabları kodsuz
  yaradılıb, nömrəni hər kəs yaza bilərdi.
- Hesabı silinmiş güzgü (tətbiqdə «Hesabı sil») `nomre = 'deleted-<id>'`, `account_id = NULL` ilə anonimləşir (həmin nömrə
  yenidən qeydiyyatdan keçəndə) — köçürmə onları atlayır.
- Admin backend-in lokal test harness-i: `database/index.js`-i `require.cache` ilə test bazasına yönəldib
  `services/loyalty/register.globalLogin`-i birbaşa çağırmaq kifayətdir (bütün serveri qaldırmadan).

## Lokal test (müvəqqəti MariaDB)

```bash
S=<scratchpad>; mariadb-install-db --no-defaults --datadir=$S/db/data
cd $S/db && mariadbd --no-defaults --datadir=$S/db/data --socket=s --port=33999 --bind-address=127.0.0.1 &
# socket yolu 107 simvoldan uzun olmasın — nisbi `--socket=s`
DB_HOST=127.0.0.1 DB_PORT=33999 DB_USER=root DB_PASSWORD= DB_NAME=unipos_test PORT=35991 POS_AUTH_MODE=compat node src/app.js
```
`dotenv` mövcud env dəyişənlərini əvəz etmir — override işləyir. Minimal sxem: profiles, terminal_groups, profile_taxes, tags, waiters, tables, table_groups, orders, orders_items (+ menyu üçün categories, products, reviews, product_modifier*).
`pkill -f "<sətir>"` istifadə etməyin — komandanın özünü də öldürür; `kill $(lsof -t -i:PORT)`.

## QR radius və boş masalar (2026-11-15, R4)

- Restoranın koordinatı `profiles.google_maps_url` (paylaşım linki) və `google_map_link` (embed, bəzən bütöv `<iframe>`)-dən çıxarılır: `!3d<lat>!4d<lng>` (yer nişanı) → `!2d<lng>!3d<lat>` (embed mərkəzi) → `?q=lat,lng` → `@lat,lng`. `maps.app.goo.gl` qısa linki yalnız Google hostlarına yönləndirmə ilə açılır (SSRF qoruması). Nəticə prosesdə keşlənir (6 saat, xəta 10 dəq) — link dəyişəndə açar da dəyişir. Qısa link real linklə yoxlanmayıb.
- Linklər admin panelə aiddir (`ADMIN_OWNED_PROFILE_FIELDS` superadmin-də) — superadmin onları nə göstərir, nə yazır.
- Boş masa hesabı buluddakı `orders`-dən gəlir (`idx_orders_profile_status_start` indeksi admin backend-dədir). Kassa oflayndırsa dolu masa boş görünə bilər — ofisiant təsdiqi buna görədir.
- Qonağın koordinatı saxlanmır, payload-da yalnız `location.distance` / `accuracy` (metr).

## Gəlib götürmə və çatdırılma (2026-11-15, R5)

- Açarlar `is_qr_takeaway`, `is_qr_delivery` defolt 0 — push mövcud restoranlarda heç nəyi dəyişmir. `describeRestaurant` → `takeaway: bool`, `delivery: { fee, minOrder, radius } | null`.
- İndiki POS takeaway/delivery-ni qəbul edəndə masa soruşur və çeki `dine_in` yazır (`qrOrderIntake.js`). POS düzəlməyənə qədər restoranlarda bu açarlar yandırılmamalıdır.
- `qr_orders.table_id` takeaway/delivery-də 0-dır; limit masasız sifariş kimi IP-yə görədir.
- Çatdırılma nöqtəsinin koordinatı payload-da saxlanır (kuryer üçün ünvanın bir hissəsidir) — radiusdakı "qonaq restorandadırmı" koordinatından fərqli olaraq.

## Qalığı bitmiş məhsul QR-da gizlənir (2026-12-04, R6)

- Kod: `src/services/productStock.service.js` → `outOfStockProductIds(profileId, { productIds })`; `getMenuList` və `qrOrder.service` `buildOrderItems` çağırır.
- Hesab admin backend-in `controller/PosAvailabilityController.js` + `InventoryService.resolveBOMToInventoryItems` / `getWarehousesForSaleDeduction` SQL nüsxəsidir. Orada qayda dəyişsə burada da dəyişdirin — test: eyni bazada iki tərəfin nəticəsi müqayisə olunub (eynidir).
- Admin-in `SALE_BOM_HYDRATE=1` rejimi (kartı filial nüsxəsindən köçürmə) burada YOXDUR — o rejim standart söndürülüdür.
- Yalnız açarı açıq məhsullar üçün bir neçə sorğu (məhsullar, kartlar BFS, hazır mallar, anbarlar, qalıq cəmi) — açarı açıq məhsul yoxdursa bir sorğu.
- Sürət: `product_bom.product_id` və `inventory_items.product_id` indeksi lazımdır (`sql/stock_indexes.sql`). Ölçü (500 min kart, 200 min mal, 40 açarlı məhsul): indekssiz +~210 ms, indekslə +~4 ms; açarsız restoran +~1 ms.

## Menyu cavabı və base64 (2026-12-31)

- `products.img` / `categories.img` fayla köçürüləndən sonra da bazada qalır — `SELECT img` onu hər dəfə oxuyur. Menyuda YALNIZ `imageColumns()` işlədin.
- QR Next cavabı keşləyir, amma Next data keşinin limiti 2 MB-dır: böyük cavab səssizcə keşlənmir və hər ziyarətçi API-yə düşür.
- `PUBLIC_API_URL` (defolt `https://qrapi.unipos.tech`) — `legacy-image` tam URL-inin domeni; QR Next `remotePatterns`-də olmalıdır.
- Menyu 5 san keşlənir (`MENU_CACHE_MS`): admin dəyişikliyi ən geci 5 san (QR-da +10 san ISR) sonra görünür.

## Kassa socket-i: rədd = klient birdəfəlik dayanır (2026-12-31)

`/pos` middleware-də `next(err)` klientə CONNECT_ERROR göndərir və socket.io-client bundan sonra özü qoşulmur. API çökəndən
sonra kassalar satış edirdi, QR menyu isə «restoran onlayn sifariş qəbul etmir» yazırdı (`online` = master kassanın socket-i).
İndi `rejectPos()`: müvəqqəti səbəblərdə (server_error, köhnə nişan, nişansız, çox cəhd) xəta göndərilmir, 15 san sonra bağlantı
kəsilir və kassa özü qoşulur. Yalnız `account_inactive` / `invalid_credentials` qəti rəddir. Artıq dayanmış kassa üçün
proqramı bir dəfə bağlayıb açmaq lazımdır.
