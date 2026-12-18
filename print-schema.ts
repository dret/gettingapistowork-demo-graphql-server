// Writes the schema that server.ts builds to schema.graphql: `npm run schema`.
import { writeFileSync } from "node:fs";
import { printSchema } from "graphql";
import { schema } from "./server.ts";

writeFileSync("schema.graphql", printSchema(schema) + "\n");
