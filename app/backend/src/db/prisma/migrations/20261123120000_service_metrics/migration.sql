-- CreateEnum
CREATE TYPE "service_metric_status" AS ENUM ('ok', 'partial', 'notReported', 'notScanned', 'notConfigured', 'unavailable');

-- CreateTable
CREATE TABLE "run_service_metrics" (
    "run_id" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "series" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "points" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_service_metrics_pkey" PRIMARY KEY ("run_id","target","series")
);

-- CreateTable
CREATE TABLE "run_service_metric_status" (
    "run_id" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "status" "service_metric_status" NOT NULL,
    "message" TEXT,
    "copied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_service_metric_status_pkey" PRIMARY KEY ("run_id","target")
);

-- AddForeignKey
ALTER TABLE "run_service_metrics" ADD CONSTRAINT "run_service_metrics_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_service_metric_status" ADD CONSTRAINT "run_service_metric_status_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
