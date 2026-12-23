-- Tarif de base du studio : 99 CHF -> 96.50 CHF par nuitée (décision de Cédric,
-- 23.12.2026). Avec les frais de paiement de 2.5 %, la nuitée revient à
-- 98.91 CHF hors taxe de séjour : le site peut annoncer « 99 CHF / nuitée ».
-- Les `rate_periods` (tarifs spéciaux de l'admin) sont laissées intactes et
-- priment sur ce tarif. Les réservations existantes gardent leur montant.
UPDATE rentable_units
SET
  default_base_rate = 96.5,
  updated_at = CURRENT_TIMESTAMP
WHERE code = 'eco-studio';
