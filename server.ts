// A GraphQL server in one file: a schema, resolvers and a fetch handler
// (Request in, Response out) over a JSON data file. graphql-js parses,
// validates and executes the queries. GraphQL Yoga is the HTTP part: it reads
// the request, answers as the GraphQL over HTTP spec says and serves GraphiQL.
import {
  getNamedType,
  getNullableType,
  GraphQLError,
  type GraphQLNamedType,
  isInterfaceType,
  isListType,
  isObjectType,
  Kind,
  type SelectionSetNode,
  type ValidationRule,
} from "graphql";
import { LocalDateResolver } from "graphql-scalars";
import { createSchema, createYoga, type Plugin } from "graphql-yoga";

// The rows of the data file. `id` is the slug in the row's URL.
export type Video = {
  __typename: "Video";
  id: string;
  title: string;
  date: string;
  url: string;
  guests: string[];
};
export type Guest = {
  __typename: "Guest";
  id: string;
  name: string;
  videos: string[];
};
export type Data = {
  videos: Omit<Video, "__typename">[];
  guests: Omit<Guest, "__typename">[];
};
export type Context = { db: ReturnType<typeof index> };

// The limits. A video has guests and a guest has videos, so without them a
// short query can ask for a very long answer.
const MAX_FIRST = 50;
const MAX_LISTS = 3;

// `first` can be sent as null, which means "no preference".
const page = (first?: number | null) =>
  Math.min(Math.max(first ?? 10, 0), MAX_FIRST);

// Global ids. A guest and a video can have the same slug, so an id is the
// type and the slug together, and `node(id:)` can find any object by it.
export const globalId = (object: Video | Guest) =>
  btoa(`${object.__typename}:${object.id}`);

function fromGlobalId(id: string) {
  try {
    const [type, slug] = atob(id).split(":");
    return { type, slug };
  } catch {
    return undefined; // not base64, so not one of ours
  }
}

// A page of a list, in the shape of the GraphQL Cursor Connections spec:
// https://relay.dev/graphql/connections.htm
const cursorOf = (node: { id: string }) => btoa(`cursor:${node.id}`);

function connection<T extends { id: string }>(
  all: T[],
  first?: number | null,
  after?: string | null,
) {
  const start =
    after == null ? 0 : all.findIndex((node) => cursorOf(node) === after) + 1;
  if (after != null && start === 0) {
    throw new GraphQLError("`after` is not a cursor from this list.");
  }
  const edges = all
    .slice(start, start + page(first))
    .map((node) => ({ node, cursor: cursorOf(node) }));
  return {
    edges,
    totalCount: all.length,
    pageInfo: {
      hasNextPage: start + edges.length < all.length,
      hasPreviousPage: start > 0,
      startCursor: edges.at(0)?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  };
}

const matching = (videos: Video[], search?: string | null) => {
  const words = (search ?? "").toLowerCase().split(/\s+/);
  return videos.filter((v) =>
    words.every((w) => v.title.toLowerCase().includes(w))
  );
};

// Everything the resolvers look up, worked out once per data file. Each row
// is tagged with its type, which is how `node` knows what it found.
function index(data: Data) {
  const videos = data.videos
    .map((v): Video => ({ ...v, __typename: "Video" }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const guests = data.guests.map((g): Guest => ({ ...g, __typename: "Guest" }));
  return {
    videos,
    guests,
    videoById: new Map(videos.map((v) => [v.id, v])),
    guestById: new Map(guests.map((g) => [g.id, g])),
    videosByGuest: new Map(
      guests.map((g) => {
        const ids = new Set(g.videos);
        return [g.id, videos.filter((v) => ids.has(v.id))];
      }),
    ),
    // By slug, as before, or by global id.
    guest(id: string) {
      const global = fromGlobalId(id);
      return this.guestById.get(global?.type === "Guest" ? global.slug : id);
    },
    node(id: string) {
      const global = fromGlobalId(id);
      if (global?.type === "Video") return this.videoById.get(global.slug);
      if (global?.type === "Guest") return this.guestById.get(global.slug);
    },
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

// Rejects a query that nests lists more than MAX_LISTS deep, before it runs.
// Lists are what multiply: each one can hold MAX_FIRST items.
const maxLists: ValidationRule = (context) => {
  const schema = context.getSchema();
  const lists = (
    set: SelectionSetNode | undefined,
    parent: GraphQLNamedType | null | undefined,
    seen: string[],
  ): number =>
    Math.max(
      0,
      ...(set?.selections ?? []).map((s) => {
        if (s.kind === Kind.FIELD) {
          const field = isObjectType(parent) || isInterfaceType(parent)
            ? parent.getFields()[s.name.value]
            : undefined;
          // No field: introspection, which has its own limit in graphql-js.
          if (!field) return 0;
          return (
            (isListType(getNullableType(field.type)) ? 1 : 0) +
            lists(s.selectionSet, getNamedType(field.type), seen)
          );
        }
        if (s.kind === Kind.INLINE_FRAGMENT) {
          const on = s.typeCondition?.name.value;
          return lists(s.selectionSet, on ? schema.getType(on) : parent, seen);
        }
        if (seen.includes(s.name.value)) return 0;
        const fragment = context.getFragment(s.name.value);
        return lists(
          fragment?.selectionSet,
          fragment && schema.getType(fragment.typeCondition.name.value),
          [...seen, s.name.value],
        );
      }),
    );
  return {
    OperationDefinition(node) {
      const found = lists(
        node.selectionSet,
        schema.getRootType(node.operation),
        [],
      );
      if (found > MAX_LISTS) {
        context.reportError(
          new GraphQLError(
            `This query nests lists ${found} deep. The limit is ${MAX_LISTS}.`,
            { nodes: node },
          ),
        );
      }
    },
  };
};

// Answers to GET can be kept by a browser or a CDN for as long as the server
// keeps the data itself.
const cacheGet: Plugin = {
  onResponse({ request, response }) {
    if (request.method === "GET" && response.ok) {
      response.headers.set("cache-control", "public, max-age=300");
    }
  },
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
          node: (_, { id }: { id: string }, { db }) => db.node(id),
          stats: (_, _args, { db }) => ({
            videos: db.videos.length,
            guests: db.guests.length,
          }),
          guest: (_, { id }: { id: string }, { db }) => db.guest(id),
          videosConnection: (
            _,
            { search, first, after }: {
              search?: string;
              first?: number;
              after?: string;
            },
            { db },
          ) => connection(matching(db.videos, search), first, after),
          videos: (
            _,
            { search, first }: { search?: string; first?: number },
            { db },
          ) => matching(db.videos, search).slice(0, page(first)),
        },
        Guest: {
          id: globalId,
          slug: (guest: Guest) => guest.id,
          videoCount: (guest: Guest) => guest.videos.length,
          videosConnection: (
            guest: Guest,
            { first, after }: { first?: number; after?: string },
            { db },
          ) => connection(db.videosByGuest.get(guest.id)!, first, after),
          videos: (guest: Guest, { first }: { first?: number }, { db }) =>
            db.videosByGuest.get(guest.id)!.slice(0, page(first)),
        },
        Video: {
          id: globalId,
          slug: (video: Video) => video.id,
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
        onValidate: ({ addValidationRule }) => addValidationRule(maxLists),
      } satisfies Plugin,
      cacheGet,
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
