-- ============================================================================
-- QR menyu sürəti — qalıq hesabı üçün indekslər (phpMyAdmin › SQL, baza seçilmiş halda)
--
-- NİYƏ (R6): GET /pos/menu «Qalıq bitəndə blokla» açıq məhsulların qalığını hesablayır
-- (src/services/productStock.service.js). Texniki kart `product_bom.product_id`, hazır məhsul malı
-- `inventory_items.product_id` ilə axtarılır — bu sütunlarda indeks yoxdursa hər menyu açılışında
-- bütün restoranların kartları başdan-başa oxunur.
-- Ölçü (2026-12-04, müvəqqəti MariaDB, 500 min kart sətri, 200 min mal, 40 açarlı məhsul):
--   indekssiz +~210 ms, indekslə +~4 ms menyu açılışına. Açarlı məhsulu olmayan restoranda +~1 ms.
-- Admin paneldə də satışda anbardan silmə eyni sütunlarla axtarır — orada da sürətlənir.
--
-- Əvvəlcə yoxlayın: aşağıdakı SHOW INDEX-də `product_id` sütununda başqa adla indeks artıq varsa,
-- həmin sətri işlətməyin (eyni sütuna ikinci indeks lazım deyil).
--
-- Yalnız indeks əlavə edir (məlumat dəyişmir), təkrar işə salmaq olar (IF NOT EXISTS).
-- InnoDB indeksi onlayn qurur — POS / admin / QR işləməyə davam edir.
-- information_schema-ya sorğu yoxdur (bax: menu_indexes.sql-dəki phpMyAdmin qeydi).
--
-- Geri qaytarmaq: DROP INDEX <ad> ON <cədvəl>;
-- ============================================================================

SHOW INDEX FROM product_bom;
SHOW INDEX FROM inventory_items;

CREATE INDEX IF NOT EXISTS idx_product_bom_product ON product_bom (product_id);
CREATE INDEX IF NOT EXISTS idx_inventory_items_product ON inventory_items (product_id);
