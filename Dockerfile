FROM node:22-slim

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY dist ./dist
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3070
ENV DB_PATH=/app/data/hub.db

EXPOSE 3070
CMD ["node", "dist/index.js"]
