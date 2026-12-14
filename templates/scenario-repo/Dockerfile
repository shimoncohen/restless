ARG RUNNER
FROM ${RUNNER}
LABEL org.opencontainers.image.source="@@GIT_URL@@"

# The runner image is root-owned below /restless; build as root, then return to the runner's user.
USER root
WORKDIR /restless/repo
COPY --chmod=0755 restless-scenarios.yaml ./
COPY --chmod=0755 scenarios scenarios
RUN node /restless/tools/scripts/build-registry.mjs --root scenarios --out _registry.@@NAME@@.js \
    && chmod 0755 _registry.@@NAME@@.js
USER 12345
WORKDIR /
