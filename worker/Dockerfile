# One image, five coding agents (claude, codex, pi, opencode, gemini). The donor image ships `sandbox-shim`, the helper
# that @cloudflare/sandbox's Files API runs inside the container.
# Keep its tag equal to the installed @cloudflare/sandbox version (package.json).
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM node:26-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep procps \
  && rm -rf /var/lib/apt/lists/*
# Pinned so a swarm run is reproducible. Bump deliberately (see docs/agents.md).
# claude-code's postinstall copies its native binary, so scripts must run for it.
RUN npm install --global @anthropic-ai/claude-code@2.1.332
RUN npm install --global --ignore-scripts @openai/codex@0.172.0 @earendil-works/pi-coding-agent@1.6.0
# opencode ships its binary as a platform optionalDependency; scripts must run.
RUN npm install --global opencode-ai@1.19.6
RUN npm install --global @google/gemini-cli@0.73.0
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN git config --system user.name "herdr-cf-sandbox" \
  && git config --system user.email "sandbox@herdr-cf-sandbox.invalid" \
  && git config --system init.defaultBranch main
WORKDIR /workspace
CMD ["sleep", "infinity"]
