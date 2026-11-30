// TEMPORARY local DbLike adapter. Remove before the final demo (ticket 10).
//
// Backs llm.ts's DbLike interface with the `postgres` npm package (tagged
// templates, Postgres wire protocol). Reads LOCAL_DATABASE_URL from env.
//
// Never prints or logs the connection string. If LOCAL_DATABASE_URL is
// missing, throws a plain-text error that names only the variable.

import postgres from "postgres";

// Local structural mirror of llm.ts's DbLike — kept in sync by hand so that
// scripts/local never imports anything from netlify/functions/_lib that
// depends on @netlify/database at module load time.
export type SqlFn = (strings: TemplateStringsArray, ...params: unknown[]) => Promise<unknown[]>;
export interface DbLike { sql: SqlFn }

export interface LocalDb extends DbLike {
  close: () => Promise<void>;
}

export function getLocalDb(): LocalDb {
  const url = process.env.LOCAL_DATABASE_URL;
  if (!url) {
    throw new Error("LOCAL_DATABASE_URL is not set");
  }

  // keep the pool tiny — this is a one-off script
  //
  // Override the jsonb serializer. The `postgres` package's default jsonb
  // serializer is `JSON.stringify`, which is applied whenever a bound
  // parameter's type is 3802 (jsonb) — including the type the server reports
  // back via ParameterDescription for a `CAST($n AS jsonb)` placeholder.
  // llm.ts writes raw_response as an ALREADY stringified JSON text
  // (`JSON.stringify(rawResponse)`), so the default serializer would stringify
  // it a second time, storing a jsonb string "{\"smoke\":true}" instead of
  // the intended object. The override keeps strings as-is and only stringifies
  // non-string values.
  const client = postgres(url, {
    max: 2,
    idle_timeout: 2,
    types: {
      jsonb: {
        to: 3802,
        from: [114, 3802], // json, jsonb
        serialize: (x: unknown): string =>
          typeof x === "string" ? x : JSON.stringify(x),
        parse: (x: string): unknown => JSON.parse(x),
      },
    },
  });

  return {
    // The `postgres` package IS a tagged-template function; forwarding the
    // TemplateStringsArray + params preserves `.raw` and parameterisation.
    sql: (strings, ...params) =>
      (client as unknown as SqlFn)(strings, ...params),
    close: async () => {
      await client.end({ timeout: 2 });
    },
  };
}
