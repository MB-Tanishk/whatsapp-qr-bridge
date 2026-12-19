FROM node:22-slim

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server.mjs conversation.mjs ./

VOLUME ["/app/sessions"]
EXPOSE 4020

CMD ["node", "server.mjs"]
