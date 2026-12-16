FROM node:20-alpine

ENV NODE_ENV=production \
    PORT=8000 \
    TZ=Asia/Shanghai \
    TMPDIR=/data

WORKDIR /app

COPY package.json package-lock.json ./
COPY lib ./lib
COPY public ./public
COPY server.js ./

VOLUME ["/data"]
EXPOSE 8000

CMD ["node", "server.js"]
