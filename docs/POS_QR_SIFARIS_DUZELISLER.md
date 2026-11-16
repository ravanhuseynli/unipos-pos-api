# POS: QR sifarişi üzrə düzəlişlər

POS developeri üçün. Bu düzəlişlər POS-un (`POS-ReDesing/electron/front`) koduna aiddir.
QR menyu (qr.unipos.tech) və QR API (qrapi.unipos.tech) tərəfi ayrıca hazırlanıb, aşağıda 3-cü bölmədə təsvir olunur.

Fayllar:
- `front/src/utils/qrOrderIntake.js`: sifarişi POS-a yazır və mətbəxə çap edir
- `front/src/utils/qrOrderManager.js`: socket-dən gələn sifariş, qəbul və rədd
- `front/src/App.jsx`: masa seçmə pəncərəsi (`SplitTableSelect`)
- `front/src/components/Receipt/KitchenReceipt.jsx`: mətbəx çekinin şablonu

---

## 1. Mətbəx çekində masa çıxmır, ofisiant "[object Object]" yazılır

**Səbəb.** `printQrOrderToKitchen` (`qrOrderIntake.js`) `processAndPrintOrders`-ə başqa formatda kontekst ötürür.
POS-un öz çapı (`Check.jsx`, `remoteOrderPrint.js`) sətir gözləyir, QR isə obyekt verir:

| Sahə | `KitchenReceipt` gözləyir | QR indi verir |
|---|---|---|
| `table` | sətir: `"5"` | obyekt: `{ id, name, hall_id }` |
| `waiter` | sətir: `"Əli"` | obyekt: `{ id, name }` → `String(waiter)` = `"[object Object]"` |
| `hallName` | sətir | ötürülmür (`hall: {…}` obyekti verilir) |
| `orderId` | çekin uuid-i | ötürülmür (`uuid` adı ilə gedir) |
| `checkData` | `{ uuid, id, sale_type, guest_count }` | ötürülmür: çek nömrəsi və qonaq sayı çıxmır |
| `terminalInfo`, `profileData`, `typeName` | dolu | ötürülmür |

`KitchenReceipt` `String(table)` və `String(waiter)` edir. Obyekt gələndə ya `[object Object]` yazılır, ya da sahə boş qalır.

**Düzəliş.** `printQrOrderToKitchen`-də `printContext` POS-un öz çapındakı kimi qurulmalıdır (bax: `Check.jsx`, `printCtx`):

```js
const printContext = {
  table: table.name || t("table"),
  waiter: waiterName || "QR Sifariş",
  hallName: table.hall_name || order.hallName || "",
  orderId: orderUuid,
  terminalInfo: profileData?.data?.terminal || {},
  typeName: t("dine_in"),          // və ya POS-un satış növü adı funksiyası
  checkData: {
    uuid: orderUuid,
    id: checkId,
    sale_type: "dine_in",
    guest_count: order.guestCount ?? 0,
  },
  profileData,                     // Redux LoginSlice.loginedProfileData
};
```

`profileData` hazırda `qrOrderManager`-in kontekstində yoxdur. `configureQrOrderManager`-ə `getProfileData` əlavə edib `writeQrOrderToPos`-a ötürmək lazımdır.

**Yoxlama:** manual rejimdə QR sifarişini qəbul edin. Mətbəx çekində "Satış yeri: Zal - 5", ofisiantın adı və çek nömrəsi çıxmalıdır.

---

## 2. Qəbul edəndə masa pəncərəsi QR-dan gələn masanı seçmir

**Səbəb.** `qrOrderManager.acceptQrOrder` şərhində yazılıb ki, QR-dan masa gəlibsə o, əvvəlcədən seçilmiş göstərilir. Amma `App.jsx`-də `SplitTableSelect`-ə sifariş ötürülmür:

```jsx
<SplitTableSelect show={!!qrTablePicker} onClose={…} onSelect={…} />
```

`SplitTableSelect` (`components/SlpitOrderModa/SplitTableSelect.jsx`) yalnız `show`, `onClose`, `onSelect` qəbul edir. Nəticədə ofisiant masa QR-ı ilə gələn sifarişdə də masanı yenidən əl ilə axtarır.

**Düzəliş:**
1. `SplitTableSelect`-ə `initialTableId` / `initialHallId` parametri əlavə edin. Pəncərə açılanda həmin zalın tabı açılsın, masa vurğulanmış (seçili) olsun.
2. `App.jsx`-də ötürün: `initialTableId={qrTablePicker?.order?.tableId}`, `initialHallId={qrTablePicker?.order?.hallId}`.
3. Masa gəlibsə, pəncərənin yuxarısında "Masa 5 · Teras — Təsdiqlə" düyməsi olsun: ofisiant bir toxunuşla təsdiqləyir, istəsə başqa masa seçir.
4. `order.tableSource` (3-cü bölmə) `"guest"`-dirsə yanında "Qonaq seçib", `"qr"`-dirsə "Masa QR-ı" yazılsın. Qonağın seçdiyi masa yoxlanmalıdır, masa QR-ı isə dəqiqdir.

**Yoxlama:**
- Masa QR-ı ilə manual sifariş: pəncərədə həmin masa seçili olmalıdır.
- Masasız QR-dan, qonağın seçdiyi masa ilə: o masa seçili, yanında "Qonaq seçib" yazılmalıdır.
- Masasız QR-dan, masa seçilmədən: əvvəlki kimi heç nə seçili olmamalıdır.

---

## 3. QR API-dən gələn yeni sahələr (`qr:order:new`)

Köhnə sahələr dəyişməyib. Yeni sahələr əlavə olunub:

| Sahə | Dəyər | Məna |
|---|---|---|
| `tableSource` | `"qr"` | Masa QR-ından gəlib, masa dəqiqdir (imzalı token) |
| | `"guest"` | Masasız (ümumi) QR-dan, qonaq boş masalardan birini **özü seçib**. Bu, ipucudur, ofisiant təsdiqləyir |
| | `null` | Masa yoxdur, ofisiant seçir (əvvəlki davranış) |
| `location` | `{ distance, accuracy }` və ya `null` | Radius yoxlanıbsa qonağın restorana məsafəsi (metr). Koordinat göndərilmir |

Diqqət ediləsi məqamlar:
- `tableSource: "guest"` olan sifarişdə `tableId`, `tableName`, `hallId`, `hallName` artıq **doludur**. Bu sifarişlər həmişə `mode: "manual"`-dır, birbaşa yazılmamalıdır, yalnız bildirişə düşməlidir. İndiki kod bunu düzgün edir: `direct` yolu yalnız `mode === "direct"`-də işləyir. Bu davranışı saxlayın.
- Bildirişdə (`NotificationSidebar`, `meta.tableName`) masa adı artıq qonağın seçdiyi masanı göstərəcək. Yanında "Qonaq seçib" yazmaq yaxşı olar.
- `location.distance` varsa bildirişdə "Restoranda · 35 m" kimi göstərmək olar (istəyə bağlı).

Masa siyahısında yalnız **boş masalar** göstərilir: aktiv, son 24 saatda açılmış açıq çeki (`orders.status = 1`) olmayan masalar. Bu, POS-un buluda sinxronundan (`SyncService`, ~2 san.) asılıdır. Kassa oflayn olanda dolu masa boş görünə bilər. Ofisiantın təsdiqi buna görə lazımdır.

---

## 3a. "Gəlib götürəcəm" (takeaway) sifarişi

Superadmində restoran üçün **"Gəlib götürmə (takeaway)"** açılıbsa (yalnız manual rejimdə), ümumi menyu QR-ında qonaq "Restoranda" və ya "Gəlib götürəcəm" seçir. Takeaway üçün qonaq QR hesabına daxil olmalıdır (nömrə WhatsApp kodu ilə təsdiqlənib). Radius və masa yoxdur.

`qr:order:new` payload-unda:

| Sahə | Dəyər |
|---|---|
| `orderType` | `"takeaway"` (restoranda olanda əvvəlki kimi `"table"`) |
| `mode` | həmişə `"manual"` |
| `tableSource`, `tableId`, `hallId`, `location` | `null` |
| `pickupAt` | Qonağın götürəcəyi vaxt (ISO, UTC). `null` — "ən tez" |
| `customer` | Həmişə doludur: `{ id, name, surname, phone }` |
| `note` | Əvvəlində `[GƏLİB GÖTÜRƏCƏK · 14:30 · +994…]` teqi olur, sonra qonağın qeydi |

**İndiki POS-da nə olur:** sifariş bildirişə düşür, kassir qeyddəki teqdən takeaway olduğunu görür. Amma "Qəbul et" basanda masa pəncərəsi açılır və çek `sale_type: "dine_in"` ilə masaya yazılır (`qrOrderIntake.js:274`, `:375`). Bu düzəlməyənə qədər restoranda takeaway açarını **yandırmayın**.

**Lazım olan düzəliş:**
1. `acceptQrOrder` (`qrOrderManager.js`): `order.orderType === "takeaway"` olanda masa pəncərəsini (`requestTable`) açmayın, birbaşa `commitQrOrder`-ə keçin.
2. `writeQrOrderToPos` (`qrOrderIntake.js`): takeaway-də çeki masasız, `sale_type: "takeaway"` ilə yaradın (POS-un öz takeaway çeki kimi, `hooks/useCreateOtherOrder.js`). Masadakı açıq çekə **əlavə etməyin** (`table_id` yoxlaması takeaway-ə aid deyil). **Xidmət haqqı tətbiq olunmasın** (`service_value: 0`): QR menyu səbətdə takeaway-də xidmət haqqını göstərmir və hesablamır.
3. Çekdə və mətbəx çekində müştərinin adını, nömrəsini və `pickupAt` vaxtını (Bakı vaxtı ilə, "14:30") göstərin.
4. Bildirişdə (`NotificationSidebar`) masa çipi yerinə "Gəlib götürəcək · 14:30" göstərin. İndi `meta.tableName` boş olduğu üçün "Masa seçilməyib" çıxır.

**Yoxlama:**
- Takeaway sifarişini qəbul edəndə masa pəncərəsi açılmamalı, kassada xidmət haqqısız takeaway çeki yaranmalıdır.
- Mətbəx çekində "Gəlib götürəcək", vaxt və müştəri nömrəsi olmalıdır.
- Qonağın telefonunda status "qəbul edildi" olmalıdır (`qr:order:status`, əvvəlki kimi).

---

## 3b. Çatdırılma sifarişi

Superadmində **"Çatdırılma"** açılıbsa (yalnız manual rejimdə), ümumi menyu QR-ında qonaq "Çatdırılma"nı seçir, QR hesabına daxil olur, ünvanı yazır və istəsə telefonun yerini əlavə edir. Restoranın ayarları: zona (metr, 0 — limitsiz), çatdırılma haqqı və minimum sifariş (₼).

`qr:order:new` payload-unda:

| Sahə | Dəyər |
|---|---|
| `orderType` | `"delivery"` |
| `mode` | həmişə `"manual"` |
| `tableSource`, `tableId`, `hallId`, `location`, `pickupAt` | `null` |
| `customer` | Həmişə doludur: `{ id, name, surname, phone }` |
| `delivery.address` | Qonağın yazdığı ünvan (məcburi) |
| `delivery.details` | Mənzil, mərtəbə, giriş (və ya `null`) |
| `delivery.location` | `{ lat, lng }` (qonaq yerini əlavə edibsə) və ya `null` |
| `delivery.mapUrl` | Google Maps linki (kuryer üçün) və ya `null` |
| `delivery.distance` | Restorana məsafə, metr (bilinirsə) |
| `deliveryFee` | Restoranın çatdırılma haqqı (₼). `total`-a **daxil deyil**: `total` yalnız məhsullardır |
| `note` | Əvvəlində `[ÇATDIRILMA · +994… · ünvan, mənzil · haqq 3.00 ₼]` teqi olur |

Zona yalnız qonaq yerini əlavə edəndə yoxlanır. Yer yoxdursa sifariş qəbul olunur və ünvanı kassa yoxlayır. Minimum sifariş QR API-də yoxlanır.

**İndiki POS-da nə olur:** takeaway-dəki kimi sifariş bildirişə düşür və kassir qeyddən çatdırılma olduğunu görür. Amma "Qəbul et" masa soruşur və çeki `dine_in` kimi masaya yazır. Bu düzəlməyənə qədər restoranda çatdırılma açarını **yandırmayın**.

**Lazım olan düzəliş:**
1. `acceptQrOrder`: `order.orderType === "delivery"` olanda masa pəncərəsini açmayın.
2. `writeQrOrderToPos`: çeki masasız, `sale_type: "delivery"` ilə yaradın və bu sahələri doldurun:
   - `delivery_fee` ← `order.deliveryFee`
   - `customer_name` ← `customer.name + " " + customer.surname`
   - `customer_phone` ← `customer.phone`
   - `customer_address` ← `delivery.address` + `delivery.details`
   - `service_value` ← `0`: xidmət haqqı tətbiq olunmur (QR menyu səbətdə göstərmir və hesablamır; POS-un öz çatdırılma çeki də belədir, `useCreateOtherOrder.js`)
   Bu sahələri `Check.jsx` və `CustomerReceipt.jsx` artıq oxuyur.
3. Kuryeri kassir mövcud `CourierModal` ilə təyin edir. Kuryerə ünvanla birlikdə `delivery.mapUrl` də göstərilsə (və ya çekdə QR kimi çap olunsa) yaxşı olar.
4. Bildirişdə masa çipi yerinə "Çatdırılma · ünvan" göstərin.

**Yoxlama:**
- Çatdırılma sifarişini qəbul edəndə masa pəncərəsi açılmamalı, çatdırılma çeki yaranmalıdır.
- Çekdə müştərinin adı, nömrəsi, ünvanı və çatdırılma haqqı olmalıdır, cəmə haqq da daxil olmalıdır. Xidmət haqqı olmamalıdır.
- Qonağın telefonunda status "qəbul edildi" olmalıdır.

---

## 4. Restoran sahibi üçün qeyd: masa QR-ı ilə sifarişdə də təsdiq

Bu, POS-da əlavə kod tələb etmir. Superadmində restoran üçün **"QR-dan Sifariş (Manual Təsdiq)"** açıq olmalıdır, "Birbaşa Masaya" isə bağlı. Manual rejimdə masa QR-ından gələn sifariş də birbaşa yazılmır: bildirişə düşür və ofisiant təsdiqləyir. 2-ci bənd düzələndən sonra masa orada hazır seçili olacaq.
