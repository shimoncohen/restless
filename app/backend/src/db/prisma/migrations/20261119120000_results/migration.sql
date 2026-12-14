-- CreateEnum
CREATE TYPE "verdict" AS ENUM ('passed', 'failed');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "run_state" ADD VALUE 'collecting';
ALTER TYPE "run_state" ADD VALUE 'passed';
ALTER TYPE "run_state" ADD VALUE 'failed';

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "collecting_at" TIMESTAMP(3),
ADD COLUMN     "incomplete" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "verdict" "verdict";

-- CreateTable
CREATE TABLE "run_results" (
    "id" SERIAL NOT NULL,
    "run_id" TEXT NOT NULL,
    "item" INTEGER,
    "requests" INTEGER NOT NULL,
    "errors" INTEGER NOT NULL,
    "error_rate" DOUBLE PRECISION,
    "achieved_rate" DOUBLE PRECISION,
    "p50_ms" DOUBLE PRECISION,
    "p90_ms" DOUBLE PRECISION,
    "p95_ms" DOUBLE PRECISION,
    "p99_ms" DOUBLE PRECISION,
    "max_ms" DOUBLE PRECISION,
    "checks_rate" DOUBLE PRECISION,
    "dropped_iterations" INTEGER NOT NULL,
    "breakpoint_rate" DOUBLE PRECISION,
    "goals" JSONB NOT NULL,

    CONSTRAINT "run_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_timeseries" (
    "id" SERIAL NOT NULL,
    "run_id" TEXT NOT NULL,
    "item" INTEGER,
    "bucket" TIMESTAMP(3) NOT NULL,
    "rate" DOUBLE PRECISION NOT NULL,
    "errors" INTEGER NOT NULL,
    "p95_ms" DOUBLE PRECISION,

    CONSTRAINT "run_timeseries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "run_results_run_id_idx" ON "run_results"("run_id");

-- CreateIndex
CREATE INDEX "run_timeseries_run_id_item_bucket_idx" ON "run_timeseries"("run_id", "item", "bucket");

-- AddForeignKey
ALTER TABLE "run_results" ADD CONSTRAINT "run_results_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_timeseries" ADD CONSTRAINT "run_timeseries_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

