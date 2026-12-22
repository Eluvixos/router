FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
WORKDIR /app
COPY --chown=node:node server.mjs ./
USER node
EXPOSE 3986
HEALTHCHECK --interval=5s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3986/health || exit 1
CMD ["node", "server.mjs"]
