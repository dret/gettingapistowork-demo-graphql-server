// What GraphQL Code Generator writes from schema.graphql. Run by `npm install`
// and before `npm run dev`, `npm test` and `npm run typecheck`.
import type { CodegenConfig } from "@graphql-codegen/cli";

export default {
  schema: "schema.graphql",
  importExtension: ".ts",
  generates: {
    // For the server: the type of every resolver, so server.ts cannot drift
    // from the schema.
    "generated/resolvers.ts": {
      plugins: ["typescript", "typescript-resolvers"],
      config: {
        useTypeImports: true,
        contextType: "../server.ts#Context",
        // What a resolver receives as its parent: the rows of the data file.
        mappers: {
          Video: "../server.ts#Video as VideoRow",
          Guest: "../server.ts#Guest as GuestRow",
        },
        scalars: { ID: "string", LocalDate: "string" },
      },
    },
    // For clients, here the tests: the type of every query's answer.
    "generated/client/": {
      preset: "client",
      documents: "server.test.ts",
      presetConfig: { fragmentMasking: false },
      config: {
        documentMode: "string",
        useTypeImports: true,
        scalars: { ID: "string", LocalDate: "string" },
      },
    },
  },
} satisfies CodegenConfig;
