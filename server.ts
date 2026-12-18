// A GraphQL server in one file: a schema, resolvers and a fetch handler
// (Request in, Response out) over a JSON data file. graphql-js parses,
// validates and executes the queries. Everything else is plain code.
import { makeExecutableSchema } from "@graphql-tools/schema";
import {
  execute,
  GraphQLError,
  Kind,
  parse,
  type SelectionSetNode,
  specifiedRules,
  validate,
  type ValidationRule,
} from "graphql";

export type Video = {
  id: string;
  title: string;
  date: string;
  url: string;
  guests: string[];
};
export type Guest = { id: string; name: string; videos: string[] };
export type Data = { videos: Video[]; guests: Guest[] };
export type Context = { db: ReturnType<typeof index> };

// A video has guests and a guest has videos, so without a limit a short query
// can ask for a very long answer.
const MAX_FIRST = 50;
const MAX_DEPTH = 6;

// `first` can be sent as null, which means "no preference".
const page = (first?: number | null) =>
  Math.min(Math.max(first ?? 10, 0), MAX_FIRST);

// Everything the resolvers look up, worked out once per data file.
function index(data: Data) {
  const videos = data.videos.toSorted((a, b) => b.date.localeCompare(a.date));
  return {
    videos,
    guests: data.guests,
    guestById: new Map(data.guests.map((g) => [g.id, g])),
    videosByGuest: new Map(
      data.guests.map((g) => {
        const ids = new Set(g.videos);
        return [g.id, videos.filter((v) => ids.has(v.id))];
      }),
    ),
  };
}

// Rejects a query that nests fields deeper than MAX_DEPTH, before it runs.
const maxDepth: ValidationRule = (context) => {
  const depth = (set: SelectionSetNode | undefined, seen: string[]): number =>
    Math.max(
      0,
      ...(set?.selections ?? []).map((s) => {
        if (s.kind === Kind.FIELD) {
          // Introspection has its own limit in graphql-js.
          return s.name.value.startsWith("__")
            ? 0
            : 1 + depth(s.selectionSet, seen);
        }
        if (s.kind === Kind.INLINE_FRAGMENT) return depth(s.selectionSet, seen);
        if (seen.includes(s.name.value)) return 0;
        return depth(context.getFragment(s.name.value)?.selectionSet, [
          ...seen,
          s.name.value,
        ]);
      }),
    );
  return {
    OperationDefinition(node) {
      const found = depth(node.selectionSet, []);
      if (found > MAX_DEPTH) {
        context.reportError(
          new GraphQLError(
            `This query is ${found} levels deep. The limit is ${MAX_DEPTH}.`,
            { nodes: node },
          ),
        );
      }
    },
  };
};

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
  const db = cached(async () => index(await load()));

  // One resolver per field that is not simply a property of its parent.
  // Each gets the parent object, the arguments and the context.
  const schema = makeExecutableSchema<Context>({
    typeDefs: sdl,
    resolvers: {
      Query: {
        stats: (_, _args, { db }) => ({
          videos: db.videos.length,
          guests: db.guests.length,
        }),
        guest: (_, { id }: { id: string }, { db }) => db.guestById.get(id),
        videos: (
          _,
          { search, first }: { search?: string; first: number },
          { db },
        ) => {
          const words = (search ?? "").toLowerCase().split(/\s+/);
          return db.videos
            .filter((v) =>
              words.every((w) => v.title.toLowerCase().includes(w))
            )
            .slice(0, page(first));
        },
      },
      Guest: {
        videoCount: (guest: Guest) => guest.videos.length,
        videos: (guest: Guest, { first }: { first: number }, { db }) =>
          db.videosByGuest.get(guest.id)!.slice(0, page(first)),
      },
      Video: {
        guests: (video: Video, _args, { db }) =>
          video.guests.map((id) => db.guestById.get(id)),
      },
    },
  });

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

    // What `graphql()` does in one call, in three, so the depth rule can be
    // added to the rules that graphql-js checks before it runs a query.
    const answer = (result: object) =>
      Response.json(result, {
        headers: { "access-control-allow-origin": "*" },
      });
    let document;
    try {
      document = parse(body?.query ?? "");
    } catch (error) {
      return answer({ errors: [error] });
    }
    const errors = validate(schema, document, [...specifiedRules, maxDepth]);
    if (errors.length > 0) return answer({ errors });

    return answer(
      await execute({
        schema,
        document,
        variableValues: body?.variables,
        operationName: body?.operationName,
        contextValue: { db: await db() } satisfies Context,
      }),
    );
  };
}
