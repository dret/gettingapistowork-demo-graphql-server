// A GraphQL server in one file: a schema, resolvers and a fetch handler
// (Request in, Response out) over a JSON data file. graphql-js parses,
// validates and executes the queries. GraphQL Yoga is the HTTP part: it reads
// the request, answers as the GraphQL over HTTP spec says and serves GraphiQL.
import {
  GraphQLError,
  Kind,
  type SelectionSetNode,
  type ValidationRule,
} from "graphql";
import { LocalDateResolver } from "graphql-scalars";
import { createSchema, createYoga, type Plugin } from "graphql-yoga";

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

// The limits. A video has guests and a guest has videos, so without them a
// short query can ask for a very long answer.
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

export function createServer(sdl: string, load: () => Promise<Data>) {
  const db = cached(async () => index(await load()));

  return createYoga<{}, Context>({
    // One resolver per field that is not simply a property of its parent.
    // Each gets the parent object, the arguments and the context.
    schema: createSchema<Context>({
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
          publishedOn: (video: Video) => video.date,
          guests: (video: Video, _args, { db }) =>
            video.guests.map((id) => db.guestById.get(id)),
        },
        LocalDate: LocalDateResolver,
      },
    }),
    context: async () => ({ db: await db() }),
    plugins: [
      {
        onValidate: ({ addValidationRule }) => addValidationRule(maxDepth),
      } satisfies Plugin,
    ],
    // Warnings and errors only. Cloudflare already logs every request.
    logging: "warn",
    graphqlEndpoint: "/graphql",
    // A browser anywhere else is sent to GraphiQL.
    landingPage: ({ url }) =>
      new Response(null, {
        status: 302,
        headers: { location: new URL("/graphql", url).href },
      }),
    graphiql: {
      title: "GraphQL demo | Getting APIs to Work",
      defaultQuery: "{\n  stats { videos guests }\n}\n",
    },
  });
}
