-- CreateEnum
CREATE TYPE "api_source" AS ENUM ('scan', 'manual');

-- CreateTable
CREATE TABLE "apis" (
    "id" SERIAL NOT NULL,
    "environment" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" "api_source" NOT NULL,
    "spec_hash" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "apis_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_instances" (
    "id" SERIAL NOT NULL,
    "api_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "namespace" TEXT,
    "service" TEXT,
    "base_url" TEXT NOT NULL,
    "spec_url" TEXT,
    "spec_hash" TEXT,
    "spec" JSONB,
    "spec_first_seen_at" TIMESTAMP(3),
    "last_seen_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_instances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "endpoints" (
    "id" SERIAL NOT NULL,
    "api_id" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "operation_id" TEXT,
    "is_write" BOOLEAN NOT NULL,

    CONSTRAINT "endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "namespace_scans" (
    "environment" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "scanned_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "namespace_scans_pkey" PRIMARY KEY ("environment","namespace")
);

-- CreateIndex
CREATE UNIQUE INDEX "apis_environment_name_key" ON "apis"("environment", "name");

-- CreateIndex
CREATE UNIQUE INDEX "api_instances_api_id_name_key" ON "api_instances"("api_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "endpoints_api_id_method_path_key" ON "endpoints"("api_id", "method", "path");

-- AddForeignKey
ALTER TABLE "api_instances" ADD CONSTRAINT "api_instances_api_id_fkey" FOREIGN KEY ("api_id") REFERENCES "apis"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "endpoints" ADD CONSTRAINT "endpoints_api_id_fkey" FOREIGN KEY ("api_id") REFERENCES "apis"("id") ON DELETE CASCADE ON UPDATE CASCADE;

