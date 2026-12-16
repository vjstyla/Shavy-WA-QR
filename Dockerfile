FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache git

COPY package.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p /app/sessions

EXPOSE 4000

CMD ["node", "src/server.js"]
