FROM node:22-alpine
WORKDIR /app
COPY server/package*.json ./server/
RUN cd server && npm ci --production
COPY server/ ./server/
COPY client/ ./client/
EXPOSE 3000
CMD ["node", "server/index.js"]
