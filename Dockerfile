FROM node:24-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV MAX_CONCURRENCY=1

COPY package.json ./
COPY src ./src

EXPOSE 3000

CMD ["npm", "start"]
