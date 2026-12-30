FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY --chown=node:node server.mjs ./
USER node
EXPOSE 3986
HEALTHCHECK --interval=5s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3986/health || exit 1
CMD ["node", "server.mjs"]
