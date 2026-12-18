// The Cloudflare Worker: the server, the schema and where the data is.
import { env } from "cloudflare:workers";
import { createServer } from "./server.ts";
import sdl from "./schema.graphql";

// Built once per Worker instance, not once per request.
const server = createServer(sdl, async () => {
  const response = await fetch(env.DATA_URL);
  if (!response.ok) {
    throw new Error(`${env.DATA_URL} answered ${response.status}`);
  }
  return response.json();
});

export default { fetch: server.fetch };
