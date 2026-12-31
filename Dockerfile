# Sandbox container for `jjh --sandbox docker` with Node 24, git, Jujutsu (jj), and Blood (clang).
# Build: docker build -t jj-harness-sandbox .
# Use:   jjh run "..." --provider openai --sandbox docker --docker-image jj-harness-sandbox
FROM node:24-trixie-slim

ARG TARGETARCH
# Keep JJ_VERSION and checksums in sync with scripts/install-jj.sh.
ARG JJ_VERSION=0.48.0
ARG BLOOD_VERSION=0.0.25
ARG BLOOD_INSTALL_COMMIT=427981f4d5a53da52eaa1f70b75170bd23c2de46
ARG BLOOD_INSTALL_SHA256=274a4dcb8b763c0f565110f77aa764f26b1d46dd071cbed569ecf195ede8adb3

ENV PATH="/opt/blood/bin:${PATH}"

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git clang lld tar \
  && rm -rf /var/lib/apt/lists/* \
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
  && curl -fsSL --retry 3 -o /tmp/blood-install.sh "https://raw.githubusercontent.com/anomalyco/blood/${BLOOD_INSTALL_COMMIT}/tools/install/install.sh" \
  && echo "${BLOOD_INSTALL_SHA256}  /tmp/blood-install.sh" | sha256sum -c - \
  && sh /tmp/blood-install.sh --version "${BLOOD_VERSION}" --root /opt/blood \
  && rm -f /tmp/blood-install.sh \
  && jj --version \
  && blood --version

WORKDIR /workspace
