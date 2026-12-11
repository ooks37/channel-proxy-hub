FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY scripts ./scripts
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3065
ENV DB_PATH=/app/data/hub.db

EXPOSE 3065
CMD ["node", "dist/index.js"]
