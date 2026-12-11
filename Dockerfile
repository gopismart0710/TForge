# TForge test server image: builds the web app and runs the API, which also serves the web app.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:web
ENV NODE_ENV=production PORT=3000 WEB_DIR=/app/apps/web/dist
EXPOSE 3000
CMD ["node", "--experimental-strip-types", "apps/api/src/main.ts"]
