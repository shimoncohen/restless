const JOB_NAME_PREFIX = 'restless-';
const MAX_LABEL_LENGTH = 63;
const MAX_RUN_ID_LENGTH = MAX_LABEL_LENGTH - JOB_NAME_PREFIX.length;
const RUN_ID_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

const isValidRunId = (runId: string): boolean => runId.length <= MAX_RUN_ID_LENGTH && RUN_ID_PATTERN.test(runId);

export { JOB_NAME_PREFIX, MAX_RUN_ID_LENGTH, RUN_ID_PATTERN, isValidRunId };
