// What Wrangler provides: wrangler.toml's [vars] and its Text rule for .graphql files.
declare namespace Cloudflare {
  interface Env {
    DATA_URL: string;
  }
}
declare module "*.graphql" {
  const text: string;
  export default text;
}
