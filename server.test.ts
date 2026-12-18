// Runs the server in Node against a data file, so no Cloudflare is needed.
// By default it downloads the open data export; DATA_FILE points at a local copy instead.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { graphql } from "./generated/client/index.ts";
import type { TypedDocumentString } from "./generated/client/graphql.ts";
import { printSchema } from "graphql";
import { createServer, schema, type Data } from "./server.ts";

const DATA_URL = "https://gettingapistowork.dev/data/gettingapistowork.json";
const data: Data = process.env.DATA_FILE
  ? JSON.parse(readFileSync(process.env.DATA_FILE, "utf8"))
  : await (await fetch(DATA_URL)).json();
const server = createServer(async () => data);

const post = (body: string, from = server) =>
  from.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

// `graphql()` checks a named query against the schema and knows the type of its
// answer, so a test that reads a field the query did not ask for does not compile.
async function ask<Result, Variables>(
  query: TypedDocumentString<Result, Variables>,
  ...[variables]: Variables extends Record<string, never> ? [] : [Variables]
) {
  const response = await post(JSON.stringify({ query, variables }));
  const body = (await response.json()) as { data: Result; errors?: { message: string }[] };
  assert.equal(body.errors, undefined);
  return body.data;
}

// For what `graphql()` would not let through.
const raw = async (query: string) =>
  (await (await post(JSON.stringify({ query }))).json()) as { data?: unknown; errors?: { message: string }[] };

test("schema.graphql is what server.ts builds", () => {
  assert.equal(
    readFileSync("schema.graphql", "utf8"),
    printSchema(schema) + "\n",
    "run `npm run schema` and commit schema.graphql",
  );
});

test("stats counts videos and guests", async () => {
  const d = await ask(graphql(`query Stats { stats { videos guests } }`));
  assert.equal(d.stats.videos, data.videos.length);
  assert.equal(d.stats.guests, data.guests.length);
});

test("a guest's videos are newest first", async () => {
  const d = await ask(
    graphql(`query Guest($id: ID!) { guest(id: $id) { name videoCount videos(first: 3) { title publishedOn } } }`),
    { id: "mike-amundsen" },
  );
  assert.equal(d.guest?.name, "Mike Amundsen");
  const dates = d.guest!.videos.map((v) => v.publishedOn);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test("publishedOn is the date, and date still answers", async () => {
  const d = await ask(graphql(`query Dates { videos(first: 1) { date publishedOn } }`));
  assert.match(d.videos[0].publishedOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(d.videos[0].publishedOn, d.videos[0].date);
});

test("node fetches a guest or a video again by its id", async () => {
  const d = await ask(
    graphql(`query Ids($slug: ID!) { guest(id: $slug) { id slug videosConnection(first: 1) { edges { node { id slug } } } } }`),
    { slug: "mike-amundsen" },
  );
  const video = d.guest!.videosConnection.edges[0].node;
  assert.equal(d.guest!.slug, "mike-amundsen");
  assert.notEqual(d.guest!.id, d.guest!.slug);

  const again = graphql(`query Again($id: ID!) { node(id: $id) { __typename id ... on Guest { name } ... on Video { title } } }`);
  const guest = (await ask(again, { id: d.guest!.id })).node;
  assert.deepEqual(guest, { __typename: "Guest", id: d.guest!.id, name: "Mike Amundsen" });
  assert.equal((await ask(again, { id: video.id })).node?.__typename, "Video");
  assert.equal((await ask(again, { id: "mike-amundsen" })).node, null);
});

test("a guest and a video with the same slug have different ids", async () => {
  // mike-amundsen is the slug of a guest and of a video.
  const d = await ask(graphql(`query Clash { videosConnection(search: "Mike Amundsen", first: 50) { edges { node { id slug } } } guest(id: "mike-amundsen") { id } }`));
  const video = d.videosConnection.edges.find((e) => e.node.slug === "mike-amundsen");
  assert.ok(video);
  assert.notEqual(video.node.id, d.guest!.id);
});

test("guest takes an id as well as a slug", async () => {
  const bySlug = await ask(graphql(`query BySlug { guest(id: "mike-amundsen") { id } }`));
  const byId = await ask(graphql(`query ById($id: ID!) { guest(id: $id) { name } }`), { id: bySlug.guest!.id });
  assert.equal(byId.guest?.name, "Mike Amundsen");
});

test("videosConnection pages through every video once", async () => {
  const pageOf = graphql(`query Page($after: String) {
    videosConnection(first: 50, after: $after) { totalCount pageInfo { hasNextPage hasPreviousPage endCursor } edges { cursor node { slug } } }
  }`);
  const seen: string[] = [];
  let after = null as string | null;
  do {
    const { videosConnection: c } = await ask(pageOf, { after });
    assert.equal(c.totalCount, data.videos.length);
    assert.equal(c.pageInfo.hasPreviousPage, after !== null);
    assert.equal(c.pageInfo.endCursor, c.edges.at(-1)!.cursor);
    seen.push(...c.edges.map((e) => e.node.slug));
    after = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : null;
  } while (after);
  assert.equal(seen.length, data.videos.length);
  assert.equal(new Set(seen).size, data.videos.length);
});

test("a guest's videosConnection counts and pages", async () => {
  const d = await ask(graphql(`query GuestPage { guest(id: "mike-amundsen") { videoCount videosConnection(first: 2) { totalCount pageInfo { hasNextPage } edges { node { publishedOn } } } } }`));
  const c = d.guest!.videosConnection;
  assert.equal(c.totalCount, d.guest!.videoCount);
  assert.equal(c.edges.length, 2);
  assert.equal(c.pageInfo.hasNextPage, true);
});

test("a cursor from nowhere is an error", async () => {
  const body = await raw('{ videosConnection(after: "nope") { totalCount } }');
  assert.match(body.errors![0].message, /not a cursor/);
});

test("unknown guest is null, not an error", async () => {
  const d = await ask(graphql(`query Nobody { guest(id: "nobody") { name } }`));
  assert.equal(d.guest, null);
});

test("search finds videos by title words", async () => {
  const d = await ask(graphql(`query Search { videos(search: "openapi", first: 5) { title guests { name } } }`));
  assert.ok(d.videos.length > 0);
  for (const v of d.videos) assert.match(v.title.toLowerCase(), /openapi/);
});

test("an invalid query gets errors", async () => {
  const body = await raw("{ nope }");
  assert.ok(body.errors!.length > 0);
});

test("first is kept between 0 and 50", async () => {
  const d = await ask(graphql(`query First { all: videos(first: 100000) { id } none: videos(first: -1) { id } }`));
  assert.equal(d.all.length, 50);
  assert.equal(d.none.length, 0);
});

test("first: null means the default", async () => {
  const d = await ask(graphql(`query FirstNull { videos(first: null) { id } }`));
  assert.equal(d.videos.length, 10);
});

test("lists three deep are allowed", async () => {
  await ask(graphql(`query ThreeLists {
    videosConnection { edges { node { guests { videosConnection { edges { node { id } } } } } } }
  }`));
});

test("lists four deep are refused before anything runs", async () => {
  const body = await raw("{ videos { guests { videos { guests { id } } } } }");
  assert.match(body.errors![0].message, /nests lists 4 deep/);
  assert.equal(body.data, undefined);
});

test("fragments count towards the nesting", async () => {
  const body = await raw(
    "{ videosConnection { edges { ...E } } } fragment E on VideoEdge { node { guests { videos { guests { id } } } } }",
  );
  assert.match(body.errors![0].message, /nests lists 4 deep/);
});

test("GraphiQL's introspection query is not too deep", async () => {
  const body = await raw(
    "{ __schema { types { fields { type { ofType { ofType { ofType { ofType { ofType { name } } } } } } } } } }",
  );
  assert.equal(body.errors, undefined);
});

test("a body that is not JSON is a 400", async () => {
  const response = await post("{nope");
  assert.equal(response.status, 400);
});

test("operationName picks the operation", async () => {
  const response = await post(JSON.stringify({
    query: "query A { stats { videos } } query B { stats { guests } }",
    operationName: "B",
  }));
  assert.deepEqual(await response.json(), { data: { stats: { guests: data.guests.length } } });
});

test("GET takes variables", async () => {
  const url = new URL("http://localhost/graphql");
  url.searchParams.set("query", "query ($id: ID!) { guest(id: $id) { name } }");
  url.searchParams.set("variables", '{"id":"mike-amundsen"}');
  const response = await server.fetch(url);
  assert.deepEqual(await response.json(), { data: { guest: { name: "Mike Amundsen" } } });
});

test("an answer to GET can be cached, an answer to POST is not marked", async () => {
  const url = new URL("http://localhost/graphql");
  url.searchParams.set("query", "{ stats { videos } }");
  assert.equal((await server.fetch(url)).headers.get("cache-control"), "public, max-age=300");
  assert.equal((await post('{"query":"{ stats { videos } }"}')).headers.get("cache-control"), null);
});

test("a browser gets GraphiQL", async () => {
  const response = await server.fetch("http://localhost/graphql", { headers: { accept: "text/html" } });
  assert.match(await response.text(), /GraphQL demo \| Getting APIs to Work/);
});

test("a browser anywhere else is sent to /graphql", async () => {
  const response = await server.fetch("http://localhost/", { headers: { accept: "text/html" } });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "http://localhost/graphql");
});

test("a failed load is tried again, and its message stays inside", async (t) => {
  t.mock.method(console, "error", () => {}); // Yoga logs the failure, as it should
  let calls = 0;
  const flaky = createServer(async () => {
    if (++calls === 1) throw new Error("the data is at https://internal.example");
    return data;
  });
  const failed = await post('{"query":"{ stats { videos } }"}', flaky);
  assert.doesNotMatch(await failed.text(), /internal\.example/);
  const body = await (await post('{"query":"{ stats { videos } }"}', flaky)).json() as { data: { stats: { videos: number } } };
  assert.equal(body.data.stats.videos, data.videos.length);
});
