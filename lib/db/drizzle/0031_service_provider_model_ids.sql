ALTER TABLE "service_vendor_dependencies"
  ADD COLUMN "model_ids" text[] DEFAULT '{}' NOT NULL;
