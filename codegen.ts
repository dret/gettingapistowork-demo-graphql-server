// What GraphQL Code Generator writes from schema.graphql: the type of every
// query's answer, for clients. Here the tests are the client. Run by
// `npm install` and before `npm test` and `npm run typecheck`.
import type { CodegenConfig } from "@graphql-codegen/cli";

export default {
  schema: "schema.graphql",
  importExtension: ".ts",
  generates: {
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
