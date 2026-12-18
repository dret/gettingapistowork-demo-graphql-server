// The Cloudflare Worker: the server and where the data is.
import { env } from "cloudflare:workers";
import { createServer } from "./server.ts";

// Built once per Worker instance, not once per request.
const server = createServer(async () => {
  const response = await fetch(env.DATA_URL);
  if (!response.ok) {
    throw new Error(`${env.DATA_URL} answered ${response.status}`);
  }
  return response.json();
});

export default { fetch: server.fetch };
