// The Cloudflare Worker: the handler, the schema, the playground, the data.
import { env } from "cloudflare:workers";
import { createHandler } from "./server.ts";
import playground from "./playground.html";
import sdl from "./schema.graphql";

// Built once per Worker instance, not once per request.
const handle = createHandler(sdl, playground, async () => {
  const response = await fetch(env.DATA_URL);
  if (!response.ok) {
    throw new Error(`${env.DATA_URL} answered ${response.status}`);
  }
  return response.json();
});

export default { fetch: (request: Request) => handle(request) };
