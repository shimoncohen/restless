-- CreateEnum
CREATE TYPE "artifact_kind" AS ENUM ('summary', 'report', 'samples');

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "upload_token_hash" TEXT;

-- CreateTable
CREATE TABLE "run_pods" (
    "run_id" TEXT NOT NULL,
    "pod" INTEGER NOT NULL,
    "exit_code" INTEGER NOT NULL,
    "completed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_pods_pkey" PRIMARY KEY ("run_id","pod")
);

-- CreateTable
CREATE TABLE "run_artifacts" (
    "id" SERIAL NOT NULL,
    "run_id" TEXT NOT NULL,
    "pod" INTEGER NOT NULL,
    "kind" "artifact_kind" NOT NULL,
    "gzip" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "run_artifacts_kind_created_at_idx" ON "run_artifacts"("kind", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "run_artifacts_run_id_pod_kind_key" ON "run_artifacts"("run_id", "pod", "kind");

-- AddForeignKey
ALTER TABLE "run_pods" ADD CONSTRAINT "run_pods_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

