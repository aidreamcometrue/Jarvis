# Zero-dependency Node 22 container for 24x7 always-on mobile Jarvis hosting
FROM node:22-slim

WORKDIR /app

COPY package.json tsconfig.json .env.example ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8799
ENV JARVIS_DATA_DIR=/app/data

RUN mkdir -p /app/data

EXPOSE 8799

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8799) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "start"]
