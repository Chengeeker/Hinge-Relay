# Build this small image from the extracted standalone Actions artifact.
FROM node:24-bookworm-slim
WORKDIR /opt/hinge
ENV HOST=0.0.0.0 PORT=8787 RELAY_DATA_DIR=/data
RUN mkdir /data && chown node:node /data
COPY relay.mjs ./
USER node
VOLUME /data
EXPOSE 8787
CMD ["node", "relay.mjs"]
