-- Client item master (point 4): tax code, material type and spec, alternative UOM with its conversion, customer item class.
ALTER TABLE item_category DROP CONSTRAINT item_category_item_class_check;
ALTER TABLE item_category ADD CONSTRAINT item_category_item_class_check CHECK (item_class IN
    ('RAW','SEMI_FINISHED','FINISHED','CONSUMABLE','TOOL','PACKING','SERVICE','SCRAP','CUSTOMER_ITEM'));

ALTER TABLE item ADD COLUMN tax_code text;
ALTER TABLE item ADD COLUMN material_type text;
ALTER TABLE item ADD COLUMN material_spec text;
ALTER TABLE item ADD COLUMN alt_uom_id uuid REFERENCES uom(uom_id);
-- how many base units make one alternative unit (for example 90 metres = 1 coil: base_qty_per_alt = 90)
ALTER TABLE item ADD COLUMN base_qty_per_alt numeric(18,3);
ALTER TABLE item ADD CONSTRAINT item_alt_uom_pair CHECK ((alt_uom_id IS NULL) = (base_qty_per_alt IS NULL));
ALTER TABLE item ADD CONSTRAINT item_base_qty_per_alt_positive CHECK (base_qty_per_alt IS NULL OR base_qty_per_alt > 0);
