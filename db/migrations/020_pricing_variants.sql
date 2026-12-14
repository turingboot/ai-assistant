CREATE TABLE pricing_variants (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  aliases jsonb NOT NULL DEFAULT '[]',
  multiplier numeric(10,4) NOT NULL CHECK (multiplier > 0),
  base_pack_size integer NOT NULL DEFAULT 10 CHECK (base_pack_size >= 1),
  base_unit_label text NOT NULL DEFAULT '盒',
  pack_size integer NOT NULL CHECK (pack_size >= 1),
  pack_unit_label text NOT NULL DEFAULT '组',
  piece_unit_label text NOT NULL DEFAULT '支',
  moq_pieces integer NOT NULL CHECK (moq_pieces >= 1),
  tier_mode text NOT NULL DEFAULT 'matched_base_tier' CHECK (tier_mode IN ('matched_base_tier', 'base_first_tier')),
  applies_to text NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all', 'include')),
  included_product_codes jsonb NOT NULL DEFAULT '[]',
  excluded_product_codes jsonb NOT NULL DEFAULT '[]',
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE UNIQUE INDEX pricing_variants_name_lower_idx ON pricing_variants (LOWER(BTRIM(name)));
