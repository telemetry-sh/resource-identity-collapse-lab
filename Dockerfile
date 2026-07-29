FROM cuelang/cue:0.17.1 AS cue

FROM node:24.4.1-alpine
WORKDIR /app
COPY --from=cue /usr/bin/cue /usr/local/bin/cue
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY model ./model
COPY public ./public
COPY src ./src
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "src/server.mjs", "serve"]
