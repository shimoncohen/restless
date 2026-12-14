ARG RUNNER
FROM ${RUNNER}
COPY --chmod=0755 restless-scenarios.yaml _registry.*.js /restless/repo/
COPY --chmod=0755 scenarios /restless/repo/scenarios
