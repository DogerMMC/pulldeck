# PullDeck demo app — a dependency-free Node HTTP server used as the
# build-mode fixture for real-Docker verification and as a sample app.
FROM node:20-alpine

WORKDIR /app
COPY server.mjs ./server.mjs

ENV PORT=8080
EXPOSE 8080

# Non-root user for good measure
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

HEALTHCHECK --interval=5s --timeout=2s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
