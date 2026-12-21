# Sandbox container for `jjh --sandbox docker` with Node 24, git, and Jujutsu (jj).
# Build: docker build -t jj-harness-sandbox .
# Use:   jjh run "..." --provider openai --sandbox docker --docker-image jj-harness-sandbox
FROM node:24-alpine

ARG TARGETARCH
ARG JJ_VERSION=0.48.0

RUN apk add --no-cache ca-certificates curl git \
  && case "${TARGETARCH}" in \
       amd64) JJ_TARGET="x86_64-unknown-linux-musl" ;; \
       arm64) JJ_TARGET="aarch64-unknown-linux-musl" ;; \
       *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
     esac \
  && curl -fsSL --retry 3 "https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-${JJ_TARGET}.tar.gz" \
     | tar -xz -C /usr/local/bin ./jj \
  && chmod +x /usr/local/bin/jj \
  && jj --version

WORKDIR /workspace
