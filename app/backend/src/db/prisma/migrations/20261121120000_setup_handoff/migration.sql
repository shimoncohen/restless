-- CreateEnum
CREATE TYPE "teardown_status" AS ENUM ('ok', 'failed');

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "teardown_message" TEXT,
ADD COLUMN     "teardown_reported_at" TIMESTAMP(3),
ADD COLUMN     "teardown_status" "teardown_status";

-- CreateTable
CREATE TABLE "run_setups" (
    "run_id" TEXT NOT NULL,
    "data" JSONB,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_setups_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "run_pod_load_done" (
    "run_id" TEXT NOT NULL,
    "pod" INTEGER NOT NULL,
    "done_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_pod_load_done_pkey" PRIMARY KEY ("run_id","pod")
);

-- AddForeignKey
ALTER TABLE "run_setups" ADD CONSTRAINT "run_setups_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_pod_load_done" ADD CONSTRAINT "run_pod_load_done_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
