// A GraphQL server in one file: a fetch handler (Request in, Response out)
// over a JSON data file. graphql-js parses, validates and executes the
// queries. Everything else is plain code.
import { buildSchema, graphql } from "graphql";

type Video = {
  id: string;
  title: string;
  date: string;
  url: string;
  guests: string[];
};
type Guest = { id: string; name: string; videos: string[] };
type Data = { videos: Video[]; guests: Guest[] };

// A video has guests and a guest has videos, so without a limit a short query
// can ask for a very long answer.
const MAX_FIRST = 50;
// `first` can be sent as null, which means "no preference".
const page = (first?: number | null) =>
  Math.min(Math.max(first ?? 10, 0), MAX_FIRST);

// Keeps what `load` returned for five minutes. A failed load is not kept: the
// next request tries again, and a failed refresh keeps the last good copy.
function cached<T>(load: () => Promise<T>, maxAge = 5 * 60_000) {
  let value: Promise<T> | undefined;
  let loadedAt = 0;
  return () => {
    if (!value || Date.now() - loadedAt > maxAge) {
      const previous = value;
      const next = load().catch((error) => {
        if (previous) return previous;
        if (value === next) value = undefined;
        throw error;
      });
      value = next;
      loadedAt = Date.now();
    }
    return value;
  };
}

export function createHandler(
  sdl: string,
  playground: string,
  load: () => Promise<Data>,
) {
  const schema = buildSchema(sdl);
  const root = cached(() => load().then(rootValue));

  // The resolvers are plain objects and functions named like the schema.
  function rootValue(data: Data) {
    const videos = [...data.videos].sort((a, b) =>
      b.date.localeCompare(a.date)
    );
    const guestById = new Map(data.guests.map((g) => [g.id, g]));

    const videoOf = (v: Video) => ({
      ...v,
      guests: v.guests.map((id) => guestOf(guestById.get(id)!)),
    });
    const guestOf = (g: Guest) => ({
      ...g,
      videoCount: g.videos.length,
      videos: ({ first }: { first: number }) =>
        videos
          .filter((v) => g.videos.includes(v.id))
          .slice(0, page(first))
          .map(videoOf),
    });

    return {
      stats: { videos: data.videos.length, guests: data.guests.length },
      guest: ({ id }: { id: string }) =>
        guestById.has(id) ? guestOf(guestById.get(id)!) : null,
      videos: ({ search, first }: { search?: string; first: number }) => {
        const words = (search ?? "").toLowerCase().split(/\s+/);
        return videos
          .filter((v) => words.every((w) => v.title.toLowerCase().includes(w)))
          .slice(0, page(first))
          .map(videoOf);
      },
    };
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/graphql") {
      return Response.redirect(new URL("/graphql", url), 302);
    }

    let body: {
      query?: string;
      variables?: Record<string, unknown>;
      operationName?: string;
    };
    try {
      if (request.method === "POST") body = await request.json();
      else if (url.searchParams.has("query")) {
        body = {
          query: url.searchParams.get("query")!,
          variables: JSON.parse(url.searchParams.get("variables") ?? "{}"),
          operationName: url.searchParams.get("operationName") ?? undefined,
        };
      } else {
        return new Response(playground, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    } catch {
      return Response.json(
        { errors: [{ message: "The request is not valid JSON." }] },
        { status: 400, headers: { "access-control-allow-origin": "*" } },
      );
    }

    const result = await graphql({
      schema,
      source: body?.query ?? "",
      variableValues: body?.variables,
      operationName: body?.operationName,
      rootValue: await root(),
    });
    return Response.json(result, {
      headers: { "access-control-allow-origin": "*" },
    });
  };
}
