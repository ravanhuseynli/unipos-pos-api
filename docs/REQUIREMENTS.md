# Tələblər

## R1 — POS API təhlükəsizliyi: terminal sessiya tokeni (2026-10-30)

**İstək:** POS API təhlükəsiz olsun. Hardcoded, 2027-ə qədər keçərli JWT yerinə terminal login olanda unikal sessiya tokeni verilsin, POS bütün sorğularda onu göndərsin. Terminal logout olmasın, hər dəfə login tələb olunmasın.

**Qəbul olunmuş qərarlar:**

| # | Qərar | Səbəb |
|---|---|---|
| 1 | JWT yox, **opaque token**, bazada yalnız SHA-256 hash | Dərhal ləğv etmək olur (şifrə dəyişəndə, logout-da); JWT-ni geri çağırmaq olmur |
| 2 | **Sürüşən 90 gün**, refresh token yoxdur | Kassa heç vaxt çıxmasın; refresh token DB-li sessiyada təhlükəsizlik vermir, offline/restart-da kassanı çıxara bilər |
| 3 | `.env`: `POS_AUTH_MODE=compat` (defolt) / `strict` | Köhnə POS-lar normal işləsin; hamısı yenilənəndən sonra strict |
| 4 | **Sessiya limiti yoxdur** | İstifadəçi istəyi. Yığılmanın qarşısını rotasiya + gündəlik təmizlik alır |
| 5 | Yalnız bu API dəyişir; POS üçün MD hazırlanır | POS-u başqa developer inteqrasiya edəcək → [`POS_SESSION_AUTH.md`](POS_SESSION_AUTH.md) |
| 6 | QR menyunun endpoint-ləri açıq qalır, cavabları dəyişmir; **`cost_price` qalır** | Bəzi restoranlar maya qiymətinə satır; QR menyu (qr.unipos.tech) asılıdır |
| 7 | Tək kassa həmişə master-dir; slave-lər login-i master-in backend-i vasitəsilə edir | POS kodu yoxlanılıb — MD-də master/slave qaydası |
| 8 | Profil deaktivdirsə 403, amma sessiya silinmir | Abunəlik bərpa olunanda yenidən login lazım olmasın |
| 9 | POS login və REST sorğuları `https://pos-api.unipos.tech/api`-yə; QR sifariş socket-i `https://qrapi.unipos.tech`-ə. POS IP ünvanını (`46.224.8.157:35627`) işlətmir | İstifadəçi API-ni domenə keçirdi (2026-10-30); HTTPS — token və şifrə şəbəkədə açıq getmir. Eyni server olduğu üçün token socket-də də keçərlidir |

| 10 | Admin backend (`api.unipos.tech`, repo `../uniposnewadmin/unipos-admin-yeni`) eyni `pst_` tokenini POS yollarında qəbul edir; `POS_AUTH_MODE=compat\|strict` orada da var | İstifadəçi istəyi (2026-10-31). Admin-də artıq `AUTH_ENFORCE=off\|compat\|strict` var idi, amma POS yolları bütün rejimlərdə tokensiz açıq idi |

| 11 | POS tərəfini də biz yazırıq (POS developeri yazmayacaq); POS-un öz lokal API-si (55667, LAN) də nişanla qorunur — `compat` indi, `strict` bütün kassalar + mobile.unipos.tech yeniləndikdən sonra | İstifadəçi istəyi (2026-10-31). Lokal API tam açıq idi; printer endpoint-ində LAN-dan komanda icrası |
| 12 | Slave login-in master-in vəziyyətini dəyişməsi (terminal ID, is_master) düzəldilmir | İstifadəçi: "toxunma" (2026-10-31). Yalnız bulud nişanının saxlanılması localhost-a bağlandı |
| 13 | POS-da TLS sertifikat yoxlaması açılır | İstifadəçi qərarı; Node 16 ilə 4 domen yoxlanılıb. Risk: HTTPS-i yoxlayan antivirus. Ayrıca commit — geri qaytarmaq asandır |
| 14 | POS işi ayrıca branch + PR (`feat/pos-session-auth`) | POS reposunda başqa developer aktiv işləyir |

**Əhatə xarici (sonraya):**
- `sapi.unipos.tech` (superadmin): terminal-control socket admin şifrəsi ilə, push bildirişlərinin `X-API-Key`-i POS kodunda sabit yazılıb, `wpbot.unipos.tech` heç bir sirr olmadan.
- Login cavablarında `profile.password` (admin şifrəsi, açıq mətn) qaytarılır — POS `TerminalControlSocket` üçün istifadə edir, ona görə toxunulmayıb.
- `terminal_password` bazada açıq mətndir (superadmin idarə edir).

## R2 — Otel rejimi: QR qonaq portalı (2026-11-03)

**İstək:** `profiles.is_hotel_mode = 1` olan obyektlərdə QR-ın giriş səhifəsi otel dizaynına keçsin
(otel məlumatı, qida və içki, spa, əyləncə, əlaqə, günün təklifi, rəy, sosial şəbəkələr, AZ/EN/RU).
Məzmun web admin paneldən idarə olunur; otel olmayan restoranlara heç nə dəyişməsin.

| # | Qərar | Səbəb |
|---|---|---|
| 1 | Bu API yalnız oxuyur: `GET /api/hotel/:username`; cədvəllərin sahibi admin backend-dir | Yazan bir yer olsun, sxem iki yerdə ayrılmasın |
| 2 | `GET /pos/menu` cavabına `profile.is_hotel_mode` əlavə olundu (sonra — qərar 11) | QR `/<u>`-da hansı görünüşü göstərəcəyini bilsin; mövcud sahələr dəyişmir |
| 3 | `is_hotel_mode` sütunu başlanğıcda `ensureColumns` ilə təmin olunur | Menyu sorğusu onu SELECT edir — sütun olmasa bütün menyular düşərdi |
| 4 | Cədvəllər yoxdursa boş məzmun, 500 yox | Admin backend gec deploy olunsa portal yenə açılır |
| 5 | Mətnlər `{az,en,ru}`; məhsullar tərcümə olunmur | İstifadəçi qərarı: «məhsullardan başqa hər şey 3 dildə» |
| 6 | Qida və içki məkanları otelin özünündür (ayrı filial deyil) — sətir + istəyə görə menyu kateqoriyası | İstifadəçi qərarı |
| 7 | «Rəy bildirin» mövcud `/review` səhifəsidir (giriş tələb edir) | İstifadəçi qərarı |
| 8 | Instagram tipli story-lər (`stories[]`), tarix aralığı Bakı vaxtı ilə API-də süzülür | Müştəri istəyi: «bugünün menyusu, bu gün hansı əyləncə» yuxarıda reklam kimi |
| 9 | Hero mətnləri (alt başlıq, şüar) və hero loqosu otelin öz məlumatıdır; sosial sıra maketdəki 5-i | İstifadəçi: «Pirgulu, Hotel & Spa restoran məlumatıdır» |
| 10 | Otel rejimini yalnız superadmin dəyişir — admin backend `PUT /profiles/:id` `is_hotel_mode`-u atır | İstifadəçi qərarı |
| 11 | **Portal menyunun özüdür**: plitə = üst kateqoriya, sətir = kateqoriya, içi = məhsul; `GET /pos/menu`-ya `general_categories` və QR sahələri əlavə olundu, `GET /hotel` yalnız parametrlər + story-lər | İstifadəçi (2026-11-03): «bunlar bizim kateqoriyalar və üst kateqoriyalar olacaq, içində məhsullar; mövcud funksionallıqdan istifadə olunsun» |
| 12 | Kateqoriya / üst kateqoriya adlarının EN/RU tərcüməsi (`name_en`, `name_ru`) — bütün restoranlar | İstifadəçi: «kateqoriyalara dil əlavə edə bilərsən» |
| 13 | Könüllü sütunlar yalnız mövcud olduqda SELECT olunur (`config/menuColumns.js`) | Menyu sorğusu bütün restoranlarındır — deploy ardıcıllığı səhv olsa da düşməsin |

Müqavilə: admin repo `docs/hotel/QR_PORTAL_CONTRACT.md`.

## R3 — Vahid müştəri hesabı: QR menyu + loyallıq (2026-11-07)

QR menyu hesabları ilə loyallıq hesabları (mobil tətbiq, client.unipos.tech) **bir telefon nömrəsi = bir hesab** olur;
QR menyuda qeydiyyat / giriş müştərini həmin restoranın admin paneldəki müştəri bazasına salır. Bütün sistemlər eyni
MySQL bazasını işlədir (sahibin təsdiqi).

| # | Qərar | Səbəb |
|---|---|---|
| 1 | Əsas hesab admin backend-in `customer_accounts` cədvəlidir; QR qeydiyyat / giriş / bərpa / şifrə dəyişməsi onunla işləyir | Sahibin qərarı — eyni nömrə + şifrə hər yerdə keçsin |
| 2 | `qr_users` güzgü kimi qalır: `account_id` (UNIQUE) əlavə olundu, `ad/soyad/nomre/sifre` hər yazıda eyniləşdirilir | `qr_orders.customer_id` və QR JWT-si onun id-sini daşıyır; köhnə QR klienti deploy zamanı işləməlidir |
| 3 | Qeydiyyatda `sms_consent = 1` | Qeydiyyat formasının altında hüquqi mətn (şərtlər, gizlilik, kampaniya mesajlarına razılıq) |
| 4 | Nömrənin hesabı varsa (tətbiqdə açılıb) qeydiyyat 409 `phone_taken` — QR menyu girişə yönləndirir | Köhnə davranışla eyni |
| 5 | `register` / `login` — könüllü `restaurant` (URL-dəki istifadəçi adı, `profiles.username`) → həmin filialda `customers` sətri (admin `accountFlow.joinVenue` mənası, mənbə `qr_menu`) | Hər restoranın müştəri bazası; kart (loyallıq) olub-olmaması admin-in qərarıdır |
| 6 | Server açılanda bir dəfəlik, təkrarlana bilən köçürmə: hesabsız `qr_users` → hesab (bcrypt heşi olduğu kimi, `sms_consent = 0`), sifariş / rəy restoranlarında `customers` sətri | Köhnə qonaqlar razılıq mətnini görməyib; köçürmə serveri gözlətmir |
| 7 | Şifrə başqa yerdə dəyişəndə / hesab silinəndə QR tokenləri burada bitir (güzgü `sifre` ≠ hesab `password_hash`) | Admin backend-də dəyişiklik olmadan da sessiyalar bitsin |
| 8 | `customer_accounts` yoxdursa köhnə (yalnız `qr_users`) axın | Admin backend gec deploy olunsa QR girişi düşməsin |

## R4 — QR sifarişində radius və masasız QR-da masa seçimi (2026-11-15)

**İstək (Cumşud + Rəvan):** QR-dan sifariş yalnız restoranda olan qonaqdan qəbul olunsun (radius). Radiusu superadmin restoran
üzrə tənzimləsin: masasız (ümumi) QR-a, masa QR-ına və ya hər ikisinə. Masasız QR-dan sifarişdə qonaq siyahıdan **yalnız boş**
masalardan birini seçsin. Hər iki halda masanı ofisiant POS-da təsdiqləsin.

| # | Qərar | Səbəb |
|---|---|---|
| 1 | Restoranın yeri ayrıca daxil edilmir: `profiles.google_maps_url` / `google_map_link`-dən götürülür (qısa link yönləndirmə ilə açılır) | Linklər admin paneldə artıq var (istifadəçi) |
| 2 | `profiles.qr_order_radius` (metr, 0 = yox), `is_qr_radius_tableless`, `is_qr_radius_table` — superadmin › QR Sifariş | "Birinə və ya hər ikisinə qoymaq" (istifadəçi) |
| 3 | Yoxlama serverdədir; qonağın GPS dəqiqliyinə 100 m-ə qədər güzəşt | Bina içində GPS 20–100 m yanılır; 1 km dəqiqlikli yer "restoranda" sayılmasın |
| 4 | Linkdən koordinat alınmırsa yoxlama işləmir (sifariş buraxılır, log) | Səhv link bütün QR sifarişlərini bağlamamalıdır |
| 5 | Boş masa = aktiv və son 24 saatda açılmış açıq çeki (`orders.status = 1`, silinməmiş) olmayan masa | POS çekləri buluda ~2 san-yə sinxron edir; sinxron alınmamış köhnə "açıq" çek masanı əbədi bağlamasın |
| 6 | Qonağın seçdiyi masa ipucudur: payload-da `tableSource: 'guest'`, `qr_orders.table_id` 0 qalır | Ofisiant təsdiqləyir; limit masasız sifarişdə IP-yə görə qalır |
| 7 | Server masa seçimini məcburi etmir (`tableId` istəyə bağlı), QR menyu edir (boş masa varsa) | Deploy zamanı köhnə klient sifariş verə bilsin; boş masa yoxdursa ofisiant seçir |
| 8 | Masa QR-ı ilə sifarişdə təsdiq üçün yeni kod yoxdur — `manual` rejim | Manual rejim artıq bildirişə salır; POS-un masa pəncərəsindəki boşluq [`POS_QR_SIFARIS_DUZELISLER.md`](POS_QR_SIFARIS_DUZELISLER.md) |
| 9 | Printerdə masa / ofisiant "[object Object]" və qəbul pəncərəsində masa — POS developeri düzəldir (MD) | İstifadəçi: "bizim tərəf" yalnız QR menyu və QR API |

## R5 — Masasız QR-da gəlib götürmə və çatdırılma (2026-11-15)

**İstək (Cumşud + Rəvan):** uzaqdan (ümumi QR / link ilə) sifarişdə qonaq "Gəlib götürəcəm" və ya "Çatdırılma" seçə bilsin.
Hər biri superadmində restoran üzrə ayrıca açarla açılsın: QR-dan sifariş qəbul edən restoran takeaway-i, çatdırılmanı və ya
heç birini qəbul etməyə bilər.

| # | Qərar | Səbəb |
|---|---|---|
| 1 | `profiles.is_qr_takeaway`, `is_qr_delivery` — ayrıca açarlar, defolt 0; yalnız `manual` rejimdə | Hər biri ayrıca tənzimlənsin (istifadəçi); kassa təsdiqləməlidir |
| 2 | Seçim yalnız masasız QR-dadır; masa QR-ı ilə sifariş həmişə restoranda | Masanın QR-ını skan edən masadadır |
| 3 | Takeaway və çatdırılmada QR hesabı məcburidir (nömrə WhatsApp kodu ilə təsdiqlənib), radius və masa yoxdur | Qonaq restoranda deyil; saxta sifarişin qarşısını nömrə alır |
| 4 | Takeaway: `pickupMinutes` (0 — ən tez, 12 saata qədər) → payload `pickupAt` (server saatı ilə) | Klient saatına güvənilmir |
| 5 | Çatdırılma: ünvan məcburi, mənzil/mərtəbə istəyə bağlı, nöqtə (GPS) istəyə bağlı → `delivery.mapUrl` | Qonaq başqa ünvana sifariş verə bilər; nöqtə kuryerə xəritə linkidir |
| 6 | `qr_delivery_radius` (m, 0 — limitsiz) yalnız nöqtə göndəriləndə yoxlanır; nöqtə yoxdursa ünvanı kassa yoxlayır | GPS-i məcburi etmək başqa ünvana sifarişi bağlayardı |
| 7 | `qr_delivery_fee`, `qr_delivery_min_order` (₼); minimum serverdə yoxlanır; haqq payload-da `deliveryFee`, `total`-a daxil deyil | POS çekin `delivery_fee`-sinə yazır |
| 8 | Köhnə POS üçün qeydin əvvəlinə `[GƏLİB GÖTÜRƏCƏK …]` / `[ÇATDIRILMA …]` teqi | POS düzələnə qədər kassir bildirişdən görsün |
| 9 | POS-da masasız takeaway/delivery çeki — POS developeri (MD 3a, 3b). Düzələnə qədər açarlar yandırılmır | İstifadəçi: "bizim tərəf" QR menyu və QR API |

## R6 — Qalığı bitmiş məhsul QR menyuda gizlənsin (2026-12-04)

**İstək (Rəvan):** məsələn, San Sebastian anbarda bitəndə QR menyuda görünməsin. Admin paneldə məhsulun «Qalıq bitəndə blokla»
açarı açıq olanda işləsin.

| # | Qərar | Səbəb |
|---|---|---|
| 1 | Yalnız `products.block_when_out_of_stock = 1` olan məhsullar gizlənir | İstifadəçi: açar açıq olanda. Anbarı dəqiq aparmayan restoranda menyu boşalmasın |
| 2 | Gizlətmə menyu oxunanda hesablanır, `is_hidden_qr` yazılmır; qalıq gələndə məhsul özü qayıdır | Əl ilə qoyulan «QR-da gizlət»-ə toxunulmasın; qalıq çox yerdən dəyişir (satış, qaimə, köçürmə, sayım …) — hər birində açar yeniləmək unudula bilərdi |
| 3 | Hesab admin `PosAvailabilityController` ilə eynidir (satış anbarları, kart, itki, iç-içə məhsul, hazır məhsul malı, `free_count`) | POS-da bloklanan QR-da gizlənsin, POS-da açılan QR-da görünsün |
| 4 | Kartı və hazır məhsul malı olmayan məhsul, taymerli xidmət gizlənmir | Qiymətləndirilə bilmir — POS da bloklamır |
| 5 | `GET /pos/menu` (QR Next, köhnə QR menyu, planşet menyusu) gizlədir; yalnız qalıq səbəbindən boşalan kateqoriya da gizlənir | Hamısı qonaq menyusudur |
| 6 | `POST /qr-orders`: səbətdə bitmiş məhsul → 400 `product_unavailable` («… bitib — səbətdən çıxarın.») | Qonağın səbətində köhnə məhsul qala bilər |
| 7 | Hesab xətası menyunu və sifarişi dayandırmır (gizlətmə olmadan davam edir) | Anbar xətası menyunu bağlamamalıdır |

## R7 — Master QR: şəbəkənin bütün filiallarının menyusu (2026-12-15)

**İstək (Rəvan):** restoranın panelində master QR olsun; skan edəndə müştəri restoranın bütün filiallarının menyularına girə bilsin.

| # | Qərar | Səbəb |
|---|---|---|
| 1 | Link `qr.unipos.tech/filiallar/<username>` — qonaq filialı seçir, filialın adi QR-ı açılır (`/<filial>`) | Hər filialın öz menyusu, səbəti, sifarişi var; master QR yalnız seçim səhifəsidir |
| 2 | Şəbəkə admin backend kimi: ana restoran + `parent_id = ana`. Linkdə şəbəkənin istənilən üzvü ola bilər | Filial admini də eyni QR-ı çap edə bilsin |
| 3 | `is_branch_sync` nəzərə alınmır | O, menyu datasının köçürülməsinə aiddir, qonağın görə biləcəyi filiallara yox |
| 4 | Menyusu bağlı filial «müvəqqəti bağlıdır» kimi qalır, keçid vermir. `is_warehouse`-a baxılmır — o, anbar **modulu** bayrağıdır | Qonaq öz filialını axtarır — yoxa çıxsa çaşar |
| 5 | Şəbəkədə tək filial varsa QR birbaşa onun menyusunu açır | Seçim mənasızdır |
| 6 | Filialı siyahıdan yalnız admin gizlədir: `profiles.is_qr_network_visible` (defolt 1), «QR kodlar › Bütün filiallar»da hər filial üçün açar. Kodda başqa gizlətmə şərti yoxdur | İstifadəçi: «filialı gizlədib açmaq admindən olsun, özün gizləmə şərti yazma» |
| 7 | Siyahının (və posterin) başlığı adminden: ana profilin `qr_network_title`-i; boşdursa ana profilin adı | Caribbean-da ana profil «Caribbean İstehsalat»dır — başlıqda o yazılırdı. İstifadəçi: «başlığı admindən təyin edək» |
| 8 | Linkin sonu admindən: ana profilin `qr_network_slug`-u (`/filiallar/caribbean`). Kiçik latın hərf, rəqəm, «-», 3–40 simvol; başqa şəbəkənin slug-u və ya username-i ola bilməz. Username linki də həmişə işləyir | İstifadəçi: «linkdə istədiyimiz adı yaza bilərik? yeniyasamal olmasın» |
