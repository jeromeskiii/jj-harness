FROM node:24-slim AS build
WORKDIR /app

# Copy repo files needed to build both the HTTP explorer and jjh STDIO adapter
COPY . .

# Build MCP server and prune devDependencies before copying into the runtime image
WORKDIR /app/mcp-server
RUN npm ci --no-audit --no-fund && npm run build && npm run build:jjh && npm prune --omit=dev

# ---------------------------------------------------------------------------
FROM node:24-slim
WORKDIR /app

# Copy built MCP server, production deps, and source code it explores
COPY --from=build /app/mcp-server/dist /app/mcp-server/dist
COPY --from=build /app/mcp-server/node_modules /app/mcp-server/node_modules
COPY --from=build /app/mcp-server/package.json /app/mcp-server/package.json
COPY --from=build /app/src /app/src
COPY --from=build /app/package.json /app/package.json
COPY --from=build /app/README.md /app/README.md

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

WORKDIR /app/mcp-server
USER node
CMD ["node", "dist/src/http.js"]
