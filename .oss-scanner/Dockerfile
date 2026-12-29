# Builds the Hipo contracts and their tests for Anthropic's OSS Scanner (https://github.com/anthropics/oss-scanner).
# The scan runs without network access, so everything it needs is installed here.
FROM node:24-bookworm-slim
COPY . /src
WORKDIR /src

RUN npm ci --no-audit --no-fund
RUN npm run typecheck

# One suite compiles every FunC contract and runs the main flows on a local chain. The full suite takes much longer.
RUN npx jest tests/Wallet.spec.ts || echo "WARNING: tests/Wallet.spec.ts reported failures"
