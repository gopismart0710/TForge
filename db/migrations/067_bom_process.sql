-- BOM processes: a process step of a BOM version, with or without material lines.
-- Pad printing is the first case: a job-order step with a charge per unit and no components.
BEGIN;

CREATE TABLE bom_process (
  bom_process_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bom_version_id   uuid NOT NULL REFERENCES bom_version(bom_version_id) ON DELETE CASCADE,
  seq_no           integer NOT NULL CHECK (seq_no > 0),
  operation_id     uuid NOT NULL REFERENCES operation(operation_id),
  is_subcontract   boolean NOT NULL DEFAULT false,
  charge_per_unit  numeric(14,4) NOT NULL DEFAULT 0 CHECK (charge_per_unit >= 0),
  UNIQUE (bom_version_id, operation_id),
  UNIQUE (bom_version_id, seq_no)
);

COMMIT;
