// Runs the handler in Node against a data file, so no Cloudflare and no network are needed.
// By default it downloads the open data export; DATA_FILE points at a local copy instead.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "./server.ts";

const DATA_URL = "https://gettingapistowork.dev/data/gettingapistowork.json";
const data = process.env.DATA_FILE
  ? JSON.parse(readFileSync(process.env.DATA_FILE, "utf8"))
  : await (await fetch(DATA_URL)).json();
const handle = createHandler(readFileSync("schema.graphql", "utf8"), "<html></html>", async () => data);

async function ask(query: string) {
  const response = await handle(
    new Request("http://localhost/graphql", { method: "POST", body: JSON.stringify({ query }) }),
  );
  return (await response.json()) as any;
}

test("stats counts videos and guests", async () => {
  const { data: d } = await ask("{ stats { videos guests } }");
  assert.equal(d.stats.videos, data.videos.length);
  assert.equal(d.stats.guests, data.guests.length);
});

test("a guest's videos are newest first", async () => {
  const { data: d } = await ask('{ guest(id: "mike-amundsen") { name videoCount videos(first: 3) { title date } } }');
  assert.equal(d.guest.name, "Mike Amundsen");
  const dates = d.guest.videos.map((v: any) => v.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test("unknown guest is null, not an error", async () => {
  const body = await ask('{ guest(id: "nobody") { name } }');
  assert.equal(body.data.guest, null);
  assert.equal(body.errors, undefined);
});

test("search finds videos by title words", async () => {
  const { data: d } = await ask('{ videos(search: "openapi", first: 5) { title guests { name } } }');
  assert.ok(d.videos.length > 0);
  for (const v of d.videos) assert.match(v.title.toLowerCase(), /openapi/);
});

test("first is kept between 0 and 50", async () => {
  const { data: d } = await ask("{ all: videos(first: 100000) { id } none: videos(first: -1) { id } }");
  assert.equal(d.all.length, 50);
  assert.equal(d.none.length, 0);
});

test("first: null means the default", async () => {
  const { data: d } = await ask("{ videos(first: null) { id } }");
  assert.equal(d.videos.length, 10);
});

test("an invalid query gets errors", async () => {
  const body = await ask("{ nope }");
  assert.ok(body.errors.length > 0);
});

test("a failed load is tried again", async () => {
  let calls = 0;
  const flaky = createHandler(readFileSync("schema.graphql", "utf8"), "", async () => {
    if (++calls === 1) throw new Error("no data yet");
    return data;
  });
  const request = () =>
    new Request("http://localhost/graphql", { method: "POST", body: '{"query":"{ stats { videos } }"}' });
  await assert.rejects(flaky(request()));
  const body = (await (await flaky(request())).json()) as any;
  assert.equal(body.data.stats.videos, data.videos.length);
});

test("a body that is not JSON is a 400", async () => {
  const response = await handle(new Request("http://localhost/graphql", { method: "POST", body: "{nope" }));
  assert.equal(response.status, 400);
});

test("operationName picks the operation", async () => {
  const response = await handle(
    new Request("http://localhost/graphql", {
      method: "POST",
      body: JSON.stringify({
        query: "query A { stats { videos } } query B { stats { guests } }",
        operationName: "B",
      }),
    }),
  );
  assert.deepEqual(await response.json(), { data: { stats: { guests: data.guests.length } } });
});

test("GET takes variables", async () => {
  const url = new URL("http://localhost/graphql");
  url.searchParams.set("query", "query ($id: ID!) { guest(id: $id) { name } }");
  url.searchParams.set("variables", '{"id":"mike-amundsen"}');
  const response = await handle(new Request(url));
  assert.deepEqual(await response.json(), { data: { guest: { name: "Mike Amundsen" } } });
});

test("six levels are allowed", async () => {
  const body = await ask("{ videos { guests { videos { guests { videos { id } } } } } }");
  assert.equal(body.errors, undefined);
});

test("a query that is too deep is refused before it runs", async () => {
  const body = await ask("{ videos { guests { videos { guests { videos { guests { videos { id } } } } } } } }");
  assert.match(body.errors[0].message, /8 levels deep/);
  assert.equal(body.data, undefined);
});

test("fragments count towards the depth", async () => {
  const body = await ask(
    "{ videos { ...V } } fragment V on Video { guests { videos { guests { videos { guests { videos { id } } } } } } }",
  );
  assert.match(body.errors[0].message, /8 levels deep/);
});

test("GraphiQL's introspection query is not too deep", async () => {
  const body = await ask(
    "{ __schema { types { fields { type { ofType { ofType { ofType { ofType { ofType { name } } } } } } } } } }",
  );
  assert.equal(body.errors, undefined);
});
