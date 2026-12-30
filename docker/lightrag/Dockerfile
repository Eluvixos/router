FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY server.mjs ./
EXPOSE 9621
HEALTHCHECK --interval=5s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:9621/health || exit 1
# Run as the image's unprivileged node user (audit L-17)
USER node
CMD ["node", "server.mjs"]
