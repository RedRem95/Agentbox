// Bun imports any file as a string with `with { type: "text" }` (CHANGELOG.md for "What's new").
declare module "*.md" {
  const text: string;
  export default text;
}
