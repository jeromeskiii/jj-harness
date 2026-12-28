# Sandbox container for `jjh --sandbox docker` with Node 24, git, and Jujutsu (jj).
# Build: docker build -t jj-harness-sandbox .
# Use:   jjh run "..." --provider openai --sandbox docker --docker-image jj-harness-sandbox
FROM node:24-alpine

ARG TARGETARCH
# Keep JJ_VERSION and checksums in sync with scripts/install-jj.sh.
ARG JJ_VERSION=0.48.0

RUN apk add --no-cache ca-certificates curl git \
  && case "${TARGETARCH}" in \
       amd64) \
         JJ_TARGET="x86_64-unknown-linux-musl"; \
         JJ_SHA256="8b9f6a597d9c06a6e12cc4462438ce0b19c8bf493344423f8d66a099601ffd2e" ;; \
       arm64) \
         JJ_TARGET="aarch64-unknown-linux-musl"; \
         JJ_SHA256="70e76772b37f5ef6bab8f896958b9bff9c9ace880b7219f7ca22a31887603dd9" ;; \
       *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
     esac \
  && curl -fsSL --retry 3 -o /tmp/jj.tar.gz "https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-${JJ_TARGET}.tar.gz" \
  && echo "${JJ_SHA256}  /tmp/jj.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/jj.tar.gz -C /usr/local/bin ./jj \
  && rm -f /tmp/jj.tar.gz \
  && chmod +x /usr/local/bin/jj \
  && jj --version

WORKDIR /workspace
