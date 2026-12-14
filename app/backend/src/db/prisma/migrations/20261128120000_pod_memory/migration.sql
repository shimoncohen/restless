-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "oom_killed_pods" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

-- AlterTable
ALTER TABLE "run_pods" ADD COLUMN     "memory_limit_bytes" BIGINT,
ADD COLUMN     "memory_peak_bytes" BIGINT;
