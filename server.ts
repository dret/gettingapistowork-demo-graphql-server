// A GraphQL server in one file: a schema, resolvers and a fetch handler
// (Request in, Response out) over a JSON data file. Pothos builds the schema
// and its resolvers together. graphql-js parses, validates and executes the
// queries. GraphQL Yoga is the HTTP part: it reads the request, answers as
// the GraphQL over HTTP spec says and serves GraphiQL.
import SchemaBuilder from "@pothos/core";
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
import { createYoga, type Plugin } from "graphql-yoga";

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

// The schema, written as code. Pothos knows the type of every parent,
// argument and return value from here, so nothing is typed by hand and a
// resolver that does not fit its field does not compile. `npm run schema`
// prints the result to schema.graphql, which stays the contract to read.
const builder = new SchemaBuilder<{
  Context: Context;
  DefaultFieldNullability: false;
  Scalars: {
    ID: { Input: string; Output: string };
    LocalDate: { Input: string; Output: string };
  };
}>({ defaultFieldNullability: false });

builder.scalarType("LocalDate", {
  description: "A date without a time, YYYY-MM-DD.",
  specifiedByURL: "https://scalars.graphql.org/andimarek/local-date.html",
  // Only ever an output here, so it only needs checking on the way out.
  serialize: (value) => LocalDateResolver.serialize(value),
});

// Every object has a global id and can be fetched again by it. Which type an
// object is comes from its `__typename`.
const NodeType = builder.interfaceRef<Video | Guest>("Node").implement({
  description: "An object that `node(id:)` can fetch again by its `id`.",
  fields: (t) => ({
    id: t.id({
      description: "Unique across all types. Treat it as opaque.",
      resolve: globalId,
    }),
  }),
});

const StatsType = builder
  .objectRef<{ videos: number; guests: number }>("Stats")
  .implement({
    description: "Numbers about the whole channel.",
    fields: (t) => ({
      videos: t.exposeInt("videos", {
        description: "How many videos there are.",
      }),
      guests: t.exposeInt("guests", {
        description: "How many guests there are.",
      }),
    }),
  });

// A Guest is a row of the data file, and so is a Video.
const GuestType = builder.objectRef<Guest>("Guest");
const VideoType = builder.objectRef<Video>("Video");

type VideoConnection = ReturnType<typeof connection<Video>>;

const PageInfoType = builder
  .objectRef<VideoConnection["pageInfo"]>("PageInfo")
  .implement({
    description: "Where a page is in its list.",
    fields: (t) => ({
      hasNextPage: t.exposeBoolean("hasNextPage", {
        description: "Whether there are more items after this page.",
      }),
      hasPreviousPage: t.exposeBoolean("hasPreviousPage", {
        description: "Whether there are items before this page.",
      }),
      startCursor: t.exposeString("startCursor", {
        description: "The cursor of the first item on this page.",
        nullable: true,
      }),
      endCursor: t.exposeString("endCursor", {
        description: "The cursor of the last item on this page.",
        nullable: true,
      }),
    }),
  });

const VideoEdgeType = builder
  .objectRef<VideoConnection["edges"][number]>("VideoEdge")
  .implement({
    description: "One video on a page.",
    fields: (t) => ({
      node: t.field({
        description: "The video.",
        type: VideoType,
        resolve: (edge) => edge.node,
      }),
      cursor: t.exposeString("cursor", {
        description: "Pass this as `after` to get the videos that follow.",
      }),
    }),
  });

const VideoConnectionType = builder
  .objectRef<VideoConnection>("VideoConnection")
  .implement({
    description: "A page of videos.",
    fields: (t) => ({
      edges: t.field({
        description: "The videos on this page, each with its cursor.",
        type: [VideoEdgeType],
        resolve: (page) => page.edges,
      }),
      pageInfo: t.field({
        description: "Where this page is in the list.",
        type: PageInfoType,
        resolve: (page) => page.pageInfo,
      }),
      totalCount: t.exposeInt("totalCount", {
        description: "How many videos the whole list has.",
      }),
    }),
  });

const useConnection =
  "Use `videosConnection`, which can page through all of them.";

GuestType.implement({
  description: "Someone who has been in a video.",
  interfaces: [NodeType],
  fields: (t) => ({
    slug: t.exposeString("id", {
      description: "The last part of the guest's URL, such as `mike-amundsen`.",
    }),
    name: t.exposeString("name", { description: "The guest's full name." }),
    videoCount: t.int({
      description: "How many videos this guest is in.",
      resolve: (guest) => guest.videos.length,
    }),
    videosConnection: t.field({
      description: `This guest's videos, newest first, a page at a time. \`first\` is at most ${MAX_FIRST}.`,
      type: VideoConnectionType,
      args: {
        first: t.arg.int({ defaultValue: 10 }),
        after: t.arg.string(),
      },
      resolve: (guest, { first, after }, { db }) =>
        connection(db.videosByGuest.get(guest.id)!, first, after),
    }),
    videos: t.field({
      description: `This guest's videos, newest first. \`first\` is at most ${MAX_FIRST}.`,
      deprecationReason: useConnection,
      type: [VideoType],
      args: { first: t.arg.int({ defaultValue: 10 }) },
      resolve: (guest, { first }, { db }) =>
        db.videosByGuest.get(guest.id)!.slice(0, page(first)),
    }),
  }),
});

VideoType.implement({
  description: "One video of the channel.",
  interfaces: [NodeType],
  fields: (t) => ({
    slug: t.exposeString("id", {
      description: "The last part of the video's URL.",
    }),
    title: t.exposeString("title", { description: "The video's title." }),
    publishedOn: t.field({
      description: "The day the video was published.",
      type: "LocalDate",
      resolve: (video) => video.date,
    }),
    date: t.exposeString("date", {
      description: "Publication date, YYYY-MM-DD.",
      deprecationReason: "Use `publishedOn`, which is a `LocalDate`.",
    }),
    url: t.exposeString("url", {
      description: "The video's page on gettingapistowork.dev.",
    }),
    guests: t.field({
      description: "The guests in this video.",
      type: [GuestType],
      resolve: (video, _args, { db }) =>
        video.guests.map((id) => db.guestById.get(id)!),
    }),
  }),
});

builder.queryType({
  description:
    "Getting APIs to Work, the YouTube channel by Erik Wilde.\nData: https://gettingapistowork.dev/data/ (CC BY 4.0)",
  fields: (t) => ({
    node: t.field({
      description: "Any object by its `id`.",
      type: NodeType,
      nullable: true,
      args: { id: t.arg.id({ required: true }) },
      resolve: (_, { id }, { db }) => db.node(id),
    }),
    stats: t.field({
      description: "Numbers about the whole channel.",
      type: StatsType,
      resolve: (_, _args, { db }) => ({
        videos: db.videos.length,
        guests: db.guests.length,
      }),
    }),
    guest: t.field({
      description:
        "One guest by the slug in their URL, such as `mike-amundsen`, or by `id`.",
      type: GuestType,
      nullable: true,
      args: { id: t.arg.id({ required: true }) },
      resolve: (_, { id }, { db }) => db.guest(id),
    }),
    videosConnection: t.field({
      description: `Videos, newest first, a page at a time. \`search\` matches words in the title. \`first\` is at most ${MAX_FIRST}.`,
      type: VideoConnectionType,
      args: {
        search: t.arg.string(),
        first: t.arg.int({ defaultValue: 10 }),
        after: t.arg.string(),
      },
      resolve: (_, { search, first, after }, { db }) =>
        connection(matching(db.videos, search), first, after),
    }),
    videos: t.field({
      description: `Videos, newest first. \`search\` matches words in the title. \`first\` is at most ${MAX_FIRST}.`,
      deprecationReason: useConnection,
      type: [VideoType],
      args: { search: t.arg.string(), first: t.arg.int({ defaultValue: 10 }) },
      resolve: (_, { search, first }, { db }) =>
        matching(db.videos, search).slice(0, page(first)),
    }),
  }),
});

// Printed in the order written here, not sorted by name.
export const schema = builder.toSchema({ sortSchema: false });

export function createServer(load: () => Promise<Data>) {
  const db = cached(async () => index(await load()));

  return createYoga<{}, Context>({
    schema,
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
