-- CreateTable
CREATE TABLE "run_service_pod_metrics" (
    "run_id" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "pod" TEXT NOT NULL,
    "series" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "points" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_service_pod_metrics_pkey" PRIMARY KEY ("run_id","target","pod","series")
);

-- AddForeignKey
ALTER TABLE "run_service_pod_metrics" ADD CONSTRAINT "run_service_pod_metrics_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
