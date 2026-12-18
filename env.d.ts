// What Wrangler provides: wrangler.toml's [vars] and its Text rule for .graphql and .html files.
declare namespace Cloudflare {
  interface Env {
    DATA_URL: string;
  }
}
declare module "*.graphql" {
  const text: string;
  export default text;
}
declare module "*.html" {
  const text: string;
  export default text;
}
