// A GraphQL server in one file: a schema, resolvers and a fetch handler
// (Request in, Response out) over a JSON data file. The schema is this file's
// TypeScript types and functions, read by Grats. graphql-js parses, validates
// and executes the queries. GraphQL Yoga is the HTTP part: it reads the
// request, answers as the GraphQL over HTTP spec says and serves GraphiQL.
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
import type { ID, Int } from "grats";
import { getSchema } from "./schema.ts";

/**
 * A date without a time, YYYY-MM-DD.
 * @gqlScalar
 * @gqlAnnotate specifiedBy(url: "https://scalars.graphql.org/andimarek/local-date.html")
 */
export type LocalDate = string;

// The types below are the rows of the data file and the GraphQL types at
// once. Grats reads the comments: a property marked `@gqlField` is a field.
// `id` is not marked: in the data it is the slug, and the GraphQL `id` is the
// global id that the `id` function further down returns.

/**
 * An object that `node(id:)` can fetch again by its `id`.
 * @gqlInterface
 */
export interface Node {
  __typename: "Video" | "Guest";
  id: string;
}

/**
 * One video of the channel.
 * @gqlType
 */
export interface Video extends Node {
  __typename: "Video";
  /**
   * The video's title.
   * @gqlField
   */
  title: string;
  /**
   * Publication date, YYYY-MM-DD.
   * @gqlField
   * @deprecated Use `publishedOn`, which is a `LocalDate`.
   */
  date: string;
  /**
   * The video's page on gettingapistowork.dev.
   * @gqlField
   */
  url: string;
  guests: string[];
}

/**
 * Someone who has been in a video.
 * @gqlType
 */
export interface Guest extends Node {
  __typename: "Guest";
  /**
   * The guest's full name.
   * @gqlField
   */
  name: string;
  videos: string[];
}

/**
 * Numbers about the whole channel.
 * @gqlType
 */
type Stats = {
  /**
   * How many videos there are.
   * @gqlField
   */
  videos: Int;
  /**
   * How many guests there are.
   * @gqlField
   */
  guests: Int;
};

/**
 * A page of videos.
 * @gqlType
 */
type VideoConnection = {
  /**
   * The videos on this page, each with its cursor.
   * @gqlField
   */
  edges: VideoEdge[];
  /**
   * Where this page is in the list.
   * @gqlField
   */
  pageInfo: PageInfo;
  /**
   * How many videos the whole list has.
   * @gqlField
   */
  totalCount: Int;
};

/**
 * One video on a page.
 * @gqlType
 */
type VideoEdge = {
  /**
   * The video.
   * @gqlField
   */
  node: Video;
  /**
   * Pass this as `after` to get the videos that follow.
   * @gqlField
   */
  cursor: string;
};

/**
 * Where a page is in its list.
 * @gqlType
 */
type PageInfo = {
  /**
   * Whether there are more items after this page.
   * @gqlField
   */
  hasNextPage: boolean;
  /**
   * Whether there are items before this page.
   * @gqlField
   */
  hasPreviousPage: boolean;
  /**
   * The cursor of the first item on this page.
   * @gqlField
   */
  startCursor: string | null;
  /**
   * The cursor of the last item on this page.
   * @gqlField
   */
  endCursor: string | null;
};

export type Data = {
  videos: Omit<Video, "__typename">[];
  guests: Omit<Guest, "__typename">[];
};

/** @gqlContext */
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
export const globalId = (object: Node) =>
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

// The resolvers. Grats reads their TypeScript types: the first parameter is
// the parent, a `Context` parameter gets the context, and every other
// parameter is a GraphQL argument. `npm run schema` writes schema.graphql and
// the executable schema from them, so there is no second copy to keep in step.

/**
 * Getting APIs to Work, the YouTube channel by Erik Wilde.
 * Data: https://gettingapistowork.dev/data/ (CC BY 4.0)
 * @gqlType
 */
export type Query = unknown;

/**
 * Any object by its `id`.
 * @gqlQueryField
 */
export function node(id: ID, { db }: Context): Node | null {
  return db.node(id) ?? null;
}

/**
 * Numbers about the whole channel.
 * @gqlQueryField
 */
export function stats({ db }: Context): Stats {
  return { videos: db.videos.length, guests: db.guests.length };
}

/**
 * One guest by the slug in their URL, such as `mike-amundsen`, or by `id`.
 * @gqlQueryField
 */
export function guest(id: ID, { db }: Context): Guest | null {
  return db.guest(id) ?? null;
}

/**
 * Videos, newest first, a page at a time. `search` matches words in the title. `first` is at most 50.
 * @gqlQueryField
 */
export function videosConnection(
  { db }: Context,
  search?: string | null,
  first: Int | null = 10,
  after?: string | null,
): VideoConnection {
  return connection(matching(db.videos, search), first, after);
}

/**
 * Videos, newest first. `search` matches words in the title. `first` is at most 50.
 * @gqlQueryField
 * @deprecated Use `videosConnection`, which can page through all of them.
 */
export function videos(
  { db }: Context,
  search?: string | null,
  first: Int | null = 10,
): Video[] {
  return matching(db.videos, search).slice(0, page(first));
}

/**
 * Unique across all types. Treat it as opaque.
 * @gqlField
 */
export function id(node: Node): ID {
  return globalId(node);
}

/**
 * The last part of the guest's URL, such as `mike-amundsen`.
 * @gqlField slug
 */
export function guestSlug(guest: Guest): string {
  return guest.id;
}

/**
 * How many videos this guest is in.
 * @gqlField
 */
export function videoCount(guest: Guest): Int {
  return guest.videos.length;
}

/**
 * This guest's videos, newest first, a page at a time. `first` is at most 50.
 * @gqlField videosConnection
 */
export function guestVideosConnection(
  guest: Guest,
  { db }: Context,
  first: Int | null = 10,
  after?: string | null,
): VideoConnection {
  return connection(db.videosByGuest.get(guest.id)!, first, after);
}

/**
 * This guest's videos, newest first. `first` is at most 50.
 * @gqlField videos
 * @deprecated Use `videosConnection`, which can page through all of them.
 */
export function guestVideos(
  guest: Guest,
  { db }: Context,
  first: Int | null = 10,
): Video[] {
  return db.videosByGuest.get(guest.id)!.slice(0, page(first));
}

/**
 * The last part of the video's URL.
 * @gqlField slug
 */
export function videoSlug(video: Video): string {
  return video.id;
}

/**
 * The day the video was published.
 * @gqlField
 */
export function publishedOn(video: Video): LocalDate {
  return video.date;
}

/**
 * The guests in this video.
 * @gqlField guests
 */
export function videoGuests(video: Video, { db }: Context): Guest[] {
  return video.guests.map((id) => db.guestById.get(id)!);
}

export function createServer(load: () => Promise<Data>) {
  const db = cached(async () => index(await load()));

  return createYoga<{}, Context>({
    // LocalDate is only ever an output here, so it only needs checking on the way out.
    schema: getSchema({
      scalars: { LocalDate: { serialize: LocalDateResolver.serialize } },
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
