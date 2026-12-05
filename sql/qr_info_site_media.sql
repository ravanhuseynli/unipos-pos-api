-- Məlumat saytının (info site) şəkil / videoları — slotlara görə.
-- Arayış üçündür: cədvəli ADMIN BACKEND server açılanda yaradır (digər admin QR cədvəlləri kimi).
-- QR API (GET /api/info-site/:username) yalnız oxuyur; cədvəl yoxdursa boş media qaytarır.
-- Müqavilə: QR front repo docs/INFO_SITE.md §1.
CREATE TABLE IF NOT EXISTS `qr_info_site_media` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `profile_id` INT NOT NULL,
  `slot` VARCHAR(32) NOT NULL,
  `type` VARCHAR(8) NOT NULL DEFAULT 'image',      -- 'image' | 'video'
  `file` VARCHAR(512) NOT NULL,                     -- '/uploads/info-….webp' və ya tam URL (https://…)
  `poster` VARCHAR(512) NULL DEFAULT NULL,          -- yalnız video: kadr şəkli ('/uploads/…' və ya tam URL)
  `title_az` VARCHAR(255) NULL DEFAULT NULL,        -- foto üçün alt/izah, film üçün ad
  `title_en` VARCHAR(255) NULL DEFAULT NULL,
  `title_ru` VARCHAR(255) NULL DEFAULT NULL,
  `duration` INT NULL DEFAULT NULL,                 -- video uzunluğu, saniyə
  `sort_order` INT NOT NULL DEFAULT 0,
  `is_active` TINYINT NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_qr_info_media_profile_slot` (`profile_id`, `slot`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
