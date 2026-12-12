import { createRelayServer } from "./server.js";

const handle = createRelayServer();
const { port, host, basePath } = handle.config;

handle.server.listen(port, host, () => {
  const prefix = basePath || "";
  console.log(
    `[agy-link-relay] listening on http://${host}:${port}${prefix}/ (ws: ${prefix}/ws)`
  );
});

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
