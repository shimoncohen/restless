FROM node:24.22.2-alpine

COPY --from=grafana/k6:2.3.0 /usr/bin/k6 /usr/bin/k6
# Group 0 with group write lets OpenShift's arbitrary UIDs write results.
RUN mkdir /results && chgrp 0 /results && chmod g+rwX /results
COPY --chmod=0555 docker/entrypoint.sh /usr/local/bin/restless-entrypoint
COPY --chmod=0444 docker/segment.sh /usr/local/lib/restless-segment.sh
COPY --chmod=0444 docker/upload.js /usr/local/lib/restless-upload.js
COPY --chmod=0555 docker/load-scenarios.sh /usr/local/bin/restless-load-scenarios
COPY --chmod=0444 docker/compose-registry.sh /usr/local/lib/restless-compose-registry.sh

WORKDIR /restless/tools
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force
COPY vitest.config.js ./
COPY scripts scripts
COPY tests/stubs tests/stubs
ENV K6_BIN=/usr/bin/k6

COPY scenarios /scenarios
RUN ln -s /scenarios scenarios

USER 12345
WORKDIR /

ENTRYPOINT ["/usr/local/bin/restless-entrypoint"]
