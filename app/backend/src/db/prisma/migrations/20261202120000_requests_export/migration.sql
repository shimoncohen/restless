-- AlterEnum
ALTER TYPE "artifact_kind" ADD VALUE 'requests';

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "requests_refused" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "run_artifacts" ADD COLUMN     "part" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lines" INTEGER;

-- DropIndex
DROP INDEX "run_artifacts_run_id_pod_kind_key";

-- CreateIndex
CREATE UNIQUE INDEX "run_artifacts_run_id_pod_kind_part_key" ON "run_artifacts"("run_id", "pod", "kind", "part");
