# gettingapistowork-demo-graphql-server

A GraphQL server in one file, over the open data of [Getting APIs to Work](https://gettingapistowork.dev/). The first demo in a short series on API management at scale: what GraphQL federation does for governing and integrating a large API landscape is the subject of the following videos.

- Video: https://youtu.be/J1Hxhf24ES4
- Page on the site: https://gettingapistowork.dev/videos/setting-up-a-graphql-server/
- Live result: https://api.gettingapistowork.dev/graphql (the full API this demo was reduced from)

## What you build

A GraphQL endpoint with four entry points, `stats`, `guest(id)`, `videosConnection(search, first, after)` and `node(id)`, a playground in the browser, and a Cloudflare Worker you can deploy with one command.

| File | What it is |
| --- | --- |
| `server.ts` | The server: types, resolvers, limits |
| `schema.graphql` | The contract: types and fields, written by Grats from `server.ts` |
| `main.ts` | The Cloudflare Worker around the server |
| `codegen.ts` | What is generated from the schema: types for the tests |
| `server.test.ts` | Tests, run in Node |

## Requirements

[Node.js](https://nodejs.org/) 22.19 or later, and 24 at most: Grats does not run on newer versions yet. A free Cloudflare account for step 5 only.

## Steps

1. **The data.** The site publishes everything as one JSON file under CC BY 4.0: https://gettingapistowork.dev/data/gettingapistowork.json. It is the only input this demo needs, and it is open. The server loads it, keeps it in memory and fetches it again after five minutes; `DATA_URL` in `wrangler.toml` points at it.
2. **The schema.** Read `schema.graphql`. Descriptions in quotes become documentation in the playground. The file is not written by hand: [Grats](https://grats.capt.dev/) reads the TypeScript types and functions in `server.ts` that carry a `@gql` comment and writes it, together with the executable schema in `schema.ts`. `npm run schema` runs it, and so do `npm install`, `npm run dev`, `npm test` and `npm run typecheck`.
3. **The server.** Read `server.ts`. [graphql-js](https://graphql.org/graphql-js/) parses, validates and executes the queries. [GraphQL Yoga](https://the-guild.dev/graphql/yoga-server) is the HTTP part: it reads the request, answers as the [GraphQL over HTTP](https://graphql.github.io/graphql-over-http/draft/) spec says, and serves the playground. A resolver is a plain TypeScript function. Its parameter and return types are the GraphQL types, so there is one definition of each and nothing to keep in step. Grats refuses a type it cannot express in GraphQL, and `npm run typecheck` lists every resolver and every test that no longer fits.
4. **Run it.**
   ```
   npm install
   npm run dev       # http://localhost:8787/graphql
   ```
   Try:
   ```
   {
     stats { videos guests }
     guest(id: "mike-amundsen") {
       name
       videosConnection(first: 3) { totalCount edges { node { title publishedOn } } }
     }
   }
   ```
   or from a terminal:
   ```
   curl -s localhost:8787/graphql -H 'content-type: application/json' \
     -d '{"query":"{ stats { videos guests } }"}'
   ```
5. **Deploy it.** `npx wrangler login`, then `npm run deploy`. The deploy gives you a `workers.dev` address. Add a custom domain in `wrangler.toml` if you have one on Cloudflare.
6. **Test it.** `npm test` downloads the data and runs the tests in Node, without Cloudflare. `npm run typecheck` checks the types.

## Limits

A video has guests and a guest has videos, so a short query can ask for a very long answer. Two limits in `server.ts` stop that: `first` is at most 50, and a query can nest lists at most 3 deep. A query that nests more is refused before it runs.

## The shape of the schema

The schema follows the conventions that GraphQL clients and tools expect:

- **Every object has a global `id`**, and `node(id:)` fetches any object again by it ([Global Object Identification](https://graphql.org/learn/global-object-identification/)). A guest and a video can have the same slug, so the `id` is not the slug. The slug is in `slug`, and `guest(id:)` takes either.
- **Lists that can grow are connections** ([Cursor Connections](https://relay.dev/graphql/connections.htm)): `videosConnection` returns a page of `edges`, a `totalCount`, and a `pageInfo` with the cursor to pass as `after` for the next page.
- **Everything has a description**, and the `LocalDate` scalar links to its specification with `@specifiedBy`.
- **Answers to GET requests carry `cache-control`**, so a browser or a CDN can keep them for five minutes, as long as the server keeps the data itself.

## Changing the schema

A client that works today should work tomorrow. So a field is not renamed or retyped: the new field is added and the old one is marked `@deprecated`, the way `Video.date` and the `videos` lists are here. On a pull request, CI runs [GraphQL Inspector](https://the-guild.dev/graphql/inspector) and fails if `schema.graphql` changed in a way that would break a client.

## What it leaves out

Authentication, federation, and persisted operations: this server answers any query that passes the limits, which is what a playground needs. An API with known clients would accept only the queries those clients were built with. The [full API](https://github.com/dret/gettingapistowork-api) has some of these.

## License

Code: MIT, see `LICENSE`. Documentation: CC BY 4.0, see `LICENSE-CONTENT.md`. The data (https://gettingapistowork.dev/data/gettingapistowork.json) has its own CC BY 4.0 license, see https://gettingapistowork.dev/data/.
