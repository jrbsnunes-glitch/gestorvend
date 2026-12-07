-- Cadastro de municípios e IBGE do fornecedor.
CREATE TABLE "City" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" VARCHAR(80) NOT NULL,
    "uf" VARCHAR(2) NOT NULL,
    "ibge" VARCHAR(7) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "City_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "City_ibge_key" ON "City"("ibge");
CREATE UNIQUE INDEX "City_nameKey_uf_key" ON "City"("nameKey", "uf");

ALTER TABLE "Supplier" ADD COLUMN "cityIbge" VARCHAR(7);

CREATE TABLE "CitySyncState" (
    "id" TEXT NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CitySyncState_pkey" PRIMARY KEY ("id")
);

INSERT INTO "City" ("id", "name", "nameKey", "uf", "ibge", "createdAt", "updatedAt")
VALUES
  ('c1a00000-0000-4000-8000-000000130260', 'Manaus', 'manaus', 'AM', '1302603', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('c1a00000-0000-4000-8000-000000130250', 'Manacapuru', 'manacapuru', 'AM', '1302504', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

UPDATE "Customer"
SET "city" = 'Manaus',
    "state" = 'AM',
    "cityIbge" = '1302603'
WHERE lower(trim("city")) = 'manaus'
  AND ("state" IS NULL OR trim("state") = '' OR upper(trim("state")) = 'AM');

UPDATE "Customer"
SET "city" = 'Manacapuru',
    "state" = 'AM',
    "cityIbge" = '1302504'
WHERE lower(trim("city")) = 'manacapuru'
  AND ("state" IS NULL OR trim("state") = '' OR upper(trim("state")) = 'AM');

UPDATE "Supplier"
SET "city" = 'Manaus',
    "state" = 'AM',
    "cityIbge" = '1302603'
WHERE lower(trim("city")) = 'manaus'
  AND ("state" IS NULL OR trim("state") = '' OR upper(trim("state")) = 'AM');

UPDATE "Supplier"
SET "city" = 'Manacapuru',
    "state" = 'AM',
    "cityIbge" = '1302504'
WHERE lower(trim("city")) = 'manacapuru'
  AND ("state" IS NULL OR trim("state") = '' OR upper(trim("state")) = 'AM');
