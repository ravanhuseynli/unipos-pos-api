-- 2026-12-04 — QR qonaq sayı + defolt taymer.
-- phpMyAdmin-də `beta_unipos` üzərində işə salın. Təkrar işə salmaq təhlükəsizdir.
-- (qrapi src/config/qrSchema.js, superadmin və admin backend bu sütunları başlananda özü də əlavə edir.)

-- Superadmin → QR Sifariş → «Qonaq sayı»: QR səbətində qonaq neçə nəfər olduğunu seçir
ALTER TABLE `profiles` ADD COLUMN IF NOT EXISTS `is_qr_guest_count` INT NOT NULL DEFAULT 0;

-- Admin → Məhsul (taymerli) → «Defolt taymer»: POS-da menyu tipi Maya olanda avtomatik başlayır
ALTER TABLE `products` ADD COLUMN IF NOT EXISTS `is_default_timer` INT NOT NULL DEFAULT 0;
